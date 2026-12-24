import { closeMessage, fillMessage, partMessage } from './messages';
import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnModuleDestroy
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { reason } from '../common/reason';
import { TradingLock } from '../common/serial';
import { within } from '../common/within';
import { AppConfig } from '../config/app.config';
import {
	EXCHANGE,
	type ExchangeClient,
	type Fill,
	type LivePosition,
	type OrderState,
	type WaitingOrder
} from '../exchange/exchange.types';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
	breakevenStop,
	formatQty,
	isFlat,
	isTighter,
	keptTakes,
	netPnl,
	type Num,
	openedQty,
	roundStop,
	roundPrice,
	sales,
	splitQty,
	settleFromFills,
	lastExit,
	stepFromPrecision,
	takeSplit
} from '../risk/risk';
import { NotifierService } from '../telegram/notifier.service';
import { heldInfo, scaleOf, scalePrice } from './symbols';
import {
	ACTIVE_STATUSES,
	CANCELING,
	clientId,
	ENDED,
	plannedOrder,
	RISK_TOLERANCE
} from './trading.constants';

type ActivePosition = Prisma.PositionGetPayload<{
	include: { signal: { include: { channel: true } } };
}>;

/** How many checks in a row to wait before acting, a check runs every 5 s */
const CHECKS = {
	unproven: 12,
	hidden: 360,
	stop: 2,
	error: 3,
	calm: 12,
	placeOften: 3,
	placeRarely: 12
};

const SHUTDOWN_LIMIT_MS = 30_000;
const NO_STOP_EVERY_MS = 5 * 60_000;
/** Every call to WEEX and the database has its own shorter limit */
const HANGS_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** The clock of WEEX and the one of the server can differ */
const CLOCK_SKEW_MS = 5000;
const ZERO = new Decimal(0);

@Injectable()
export class PositionMonitor
	implements OnApplicationBootstrap, OnModuleDestroy
{
	private readonly logger = new Logger(PositionMonitor.name);
	private timer: NodeJS.Timeout | null = null;
	/** When the check that runs now has started */
	private started: number | null = null;
	private readonly streaks = new Map<string, number>();
	/** Good checks in a row since the owner was told about a trouble */
	private readonly calm = new Map<string, number>();
	/** Takes sold by market because the price was already past them */
	private readonly soldTakes = new Set<number>();
	/** Closes the bot has planned itself and not sent yet */
	private readonly unsent = new Set<number>();

	constructor(
		private readonly config: AppConfig,
		private readonly prisma: PrismaService,
		@Inject(EXCHANGE) private readonly exchange: ExchangeClient,
		private readonly notifier: NotifierService,
		private readonly lock: TradingLock
	) {}

	onApplicationBootstrap() {
		this.timer = setInterval(
			() => void this.tick(),
			this.config.positionPollMs
		);
	}

	async onModuleDestroy() {
		if (this.timer) clearInterval(this.timer);
		await within(SHUTDOWN_LIMIT_MS, this.lock.idle()).catch(error =>
			this.logger.error(`A check is still running: ${reason(error)}`)
		);
	}

	/** Counts how many checks in a row something has been wrong */
	private streak(key: string) {
		const count = (this.streaks.get(key) ?? 0) + 1;
		this.streaks.set(key, count);
		return count;
	}

	async tick() {
		if (this.started !== null) {
			if (Date.now() - this.started > HANGS_MS) {
				await this.notifier.alert(
					'hangs',
					'🚨 The position check hangs, stops and takes are not moved now. Those on WEEX still work. Restart the bot if this goes on'
				);
			}
			return;
		}
		this.started = Date.now();
		try {
			await this.watch('monitor', 'Position check', () =>
				this.lock.run(() => this.check())
			);
		} finally {
			this.started = null;
		}
	}

	/** One failed answer is not news, the same trouble several times is */
	private async watch<T>(key: string, title: string, work: () => Promise<T>) {
		let result: T;
		try {
			result = await work();
		} catch (error) {
			const text = `${title} failed: ${reason(error)}`;
			this.logger.error(text);
			if (this.streak(key) >= CHECKS.error) {
				this.calm.set(key, 0);
				await this.notifier.alert(key, `❌ ${text}`);
			} else if (this.calm.has(key)) {
				this.calm.set(key, 0);
			}
			return null;
		}
		this.streaks.delete(key);
		const good = this.calm.get(key);
		if (good === undefined) return result;
		// WEEX can fail on and off, so one good check is not the end of it
		if (good + 1 < CHECKS.calm) {
			this.calm.set(key, good + 1);
		} else {
			this.calm.delete(key);
			await this.notifier.recovered(key, `✅ ${title} works again`);
		}
		return result;
	}

	private async check() {
		const positions = await this.prisma.position.findMany({
			where: { status: { in: ACTIVE_STATUSES }, dryRun: this.config.dryRun },
			include: { signal: { include: { channel: true } } }
		});
		const each = async (
			list: ActivePosition[],
			work: (position: ActivePosition) => Promise<void>
		) => {
			for (const position of list) {
				await this.watch(
					`position ${position.id}`,
					`${position.symbol} #${position.id}`,
					() => work(position)
				);
			}
		};
		await each(
			positions.filter(position => position.status === 'PENDING'),
			position => this.checkPending(position)
		);
		const open = positions.filter(position => position.status !== 'PENDING');
		if (!open.length) return;
		const [live, waiting] = await Promise.all([
			this.exchange.positions(),
			// A close or a filled take is seen without this list too
			this.watch('orders', 'Reading stops and takes', () =>
				this.exchange.waitingOrders()
			)
		]);
		await each(open, position =>
			this.checkOpen(
				position,
				live.find(
					item => item.symbol === position.symbol && item.side === position.side
				),
				waiting
			)
		);
	}

	private async checkPending(position: ActivePosition) {
		const ageMin = (Date.now() - position.createdAt.getTime()) / 60000;
		const entryOrderId =
			position.entryOrderId ?? (await this.findEntry(position, ageMin));
		if (!entryOrderId) return;

		const { symbol } = position;
		const asked = await this.prisma.order.findMany({
			where: { positionId: position.id, kind: 'CLOSE', status: 'NEW' }
		});
		const ttlMin = this.config.risk.limitOrderTtlMin;
		const expired = ageMin >= ttlMin;
		let state = await this.exchange.order(symbol, entryOrderId);
		if (!ENDED.includes(state.status)) {
			const leave =
				asked.length > 0 ||
				expired ||
				(state.executedQty > 0 && (await this.needsCare(position)));
			if (!leave) return;
			const cancelError = await this.exchange
				.cancelOrder(symbol, entryOrderId)
				.then(
					() => null,
					(error: Error) => error
				);
			state = await this.exchange.order(symbol, entryOrderId);
			if (!ENDED.includes(state.status)) {
				if (cancelError) throw cancelError;
				return;
			}
		}
		this.streaks.delete(`bare ${position.id}`);
		if (state.status === 'FILLED' || state.executedQty > 0) {
			const closing = asked.some(order => Number(order.qty) > 0);
			if (state.status !== 'FILLED' && !asked.length) {
				await this.notifier.alert(
					`rest ${position.id}`,
					`ℹ️ ${symbol}: only ${state.executedQty} of ${Number(position.qty)} filled, the rest of the limit is cancelled`,
					DAY_MS
				);
			}
			return this.onFilled(position, state, closing, asked.length > 0);
		}
		await this.prisma.$transaction([
			this.prisma.position.update({
				where: { id: position.id },
				data: { status: 'CANCELLED', remainingQty: 0, closedAt: new Date() }
			}),
			this.prisma.order.updateMany({
				where: { positionId: position.id, status: 'NEW' },
				data: { status: 'CANCELED' }
			})
		]);
		await this.notifier.send(
			asked.length
				? `🚫 ${symbol}: entry cancelled, nothing was filled`
				: expired
					? `⌛ ${symbol}: limit was not filled in ${ttlMin} min, cancelled`
					: `🚫 ${symbol}: entry order ${state.status.toLowerCase()}`
		);
	}

	/** A limit filled in part, is it time to manage this part without the rest? */
	private async needsCare(position: ActivePosition) {
		const { id, symbol, side, signal } = position;
		await this.notifier.alert(
			`partly ${id}`,
			`⏳ ${symbol}: only a part of the limit has filled. The bot waits for the rest and places the takes when it is full or when the price goes half way to the first one`,
			DAY_MS
		);
		const stop = await this.exchange.findStopLoss(symbol, side);
		if (stop) this.streaks.delete(`bare ${id}`);
		else if (this.streak(`bare ${id}`) >= CHECKS.stop) return true;

		const [target = 0] = signal.targets as number[];
		const first = scalePrice(target, scaleOf(symbol, signal.symbol));
		const halfWay = (Number(position.entryPrice) + first) / 2;
		return !isTighter(side, halfWay, await this.exchange.lastPrice(symbol));
	}

	/** WEEX did not confirm the entry, so look for it by our own id */
	private async findEntry(position: ActivePosition, ageMin: number) {
		const entry = await this.prisma.order.findFirst({
			where: { positionId: position.id, kind: 'ENTRY' }
		});
		const orderId =
			entry &&
			(entry.exchangeOrderId ??
				(await this.exchange.findOrder(position.symbol, entry.clientOrderId)));
		if (orderId) {
			await this.prisma.$transaction([
				this.prisma.order.update({
					where: { id: entry.id },
					data: { exchangeOrderId: orderId }
				}),
				this.prisma.position.update({
					where: { id: position.id },
					data: { entryOrderId: orderId }
				})
			]);
			return orderId;
		}
		if (ageMin < 2) return null;
		await this.prisma.$transaction([
			this.prisma.position.update({
				where: { id: position.id },
				data: { status: 'FAILED', remainingQty: 0, closedAt: new Date() }
			}),
			this.prisma.signal.update({
				where: { id: position.signalId },
				data: { status: 'FAILED', skipReason: 'WEEX has no entry order' }
			}),
			this.prisma.order.updateMany({
				where: { positionId: position.id, status: 'NEW' },
				data: { status: 'CANCELED' }
			})
		]);
		await this.notifier.send(
			`🚨 ${position.symbol} #${position.id}: WEEX has no entry order, marked failed. Check WEEX for an open position`
		);
		return null;
	}

	private async onFilled(
		position: ActivePosition,
		{ avgPrice, executedQty }: OrderState,
		closing: boolean,
		cancelled: boolean
	) {
		const { symbol, side } = position;
		await this.prisma.order.updateMany({
			where: { positionId: position.id, kind: 'ENTRY' },
			data: { status: 'FILLED' }
		});
		const info = await heldInfo(this.exchange, symbol);
		const live = await this.exchange.position(symbol, side);
		const last = await this.exchange.lastPrice(symbol);
		// The average of the order can be the price of its last fill
		const average = live?.size === executedQty ? live.entryPrice : 0;
		const entryPrice = Number(
			(average || avgPrice || live?.entryPrice || last).toPrecision(8)
		);
		const qty = new Decimal(
			executedQty || live?.size || position.qty.toString()
		);
		if (!live) return this.onGone(position, entryPrice, qty, qty);
		this.streaks.delete(`gone ${position.id}`);

		const scale = scaleOf(symbol, position.signal.symbol);
		const original = scalePrice(Number(position.signal.stop), scale);
		let stop = Number(position.stopPrice);
		const pnlAt = (price: Num, part: Num = qty) =>
			netPnl(side, entryPrice, price, part, this.fee(info.takerFee)).toNumber();
		// The author may have edited it to one the bot refused
		const allowed =
			-pnlAt(original) <= Number(position.riskUsd) * RISK_TOLERANCE;
		if (stop !== original && !isTighter(side, last, stop) && allowed) {
			await this.notifier.alert(
				`past ${position.id}`,
				`⚠️ ${symbol}: stop ${stop} is already past the last price after the fill, using the signal stop ${original}`,
				DAY_MS
			);
			stop = original;
		}
		let stopPrice = roundStop(side, stop, info.pricePrecision).toString();
		const attached = await this.exchange.findStopLoss(symbol, side);
		let slOrderId = attached?.id ?? null;
		if (attached) {
			try {
				if (attached.trigger !== Number(stopPrice)) {
					await this.exchange.moveStop(attached.id, stopPrice);
				}
			} catch (error) {
				await this.prisma.order.create({
					data: plannedOrder(position.id, 'STOP_LOSS', '0', stopPrice)
				});
				await this.notifier.send(
					`⚠️ ${symbol}: could not set the stop to ${stopPrice} (${reason(error)}), the bot will try again`
				);
				if (attached.trigger) stopPrice = String(attached.trigger);
			}
		} else {
			try {
				slOrderId = await this.exchange.placeStopLoss({
					symbol,
					side,
					triggerPrice: stopPrice,
					clientOrderId: clientId(position.id, 's')
				});
			} catch (error) {
				await this.planClose(position, qty);
				await this.notifier.send(
					`🚨 ${symbol}: could not place stop (${reason(error)}), closing now`
				);
			}
		}

		const keep = slOrderId && !closing;
		const targets = keep ? (position.signal.targets as number[]) : [];
		const parts = splitQty(
			qty,
			takeSplit(
				targets.length,
				position.signal.channel.takeSplit as number[] | null
			),
			stepFromPrecision(info.quantityPrecision),
			info.minQty
		);
		const takes = targets.flatMap((target, index) => {
			const part = parts[index];
			if (!part || part.lte(0)) return [];
			return [
				{
					price: scalePrice(target, scale),
					qty: part.toString(),
					clientOrderId: clientId(position.id, `t${index + 1}`)
				}
			];
		});
		await this.prisma.$transaction([
			this.prisma.position.update({
				where: { id: position.id },
				data: {
					status: 'OPEN',
					entryPrice,
					qty: qty.toString(),
					remainingQty: qty.toString(),
					slOrderId,
					stopPrice,
					openedAt: new Date()
				}
			}),
			this.prisma.order.createMany({
				data: takes.map(take => ({
					...take,
					positionId: position.id,
					kind: 'TAKE_PROFIT' as const,
					status: 'NEW'
				}))
			}),
			// A cancel of the entry is not needed any more, a close is
			this.prisma.order.updateMany({
				where: { positionId: position.id, kind: 'CLOSE', qty: 0 },
				data: { status: 'CANCELED' }
			})
		]);
		if (cancelled && !closing) {
			await this.notifier.send(
				`⚠️ ${symbol}: ${qty.toString()} filled before the cancel, the bot keeps it with its stop and takes`
			);
		}
		if (keep) {
			await this.notifier.sendHtml(
				fillMessage({
					side,
					symbol,
					leverage: position.leverage,
					riskUsd: Number(position.riskUsd),
					entry: entryPrice,
					stop: Number(stopPrice),
					atStop: pnlAt(stopPrice),
					takes: takes.map(take => ({
						price: take.price,
						usd: pnlAt(take.price, take.qty)
					}))
				})
			);
		}
		await this.placePlanned(position, qty, [], true);
	}

	/**
	 * Takes and closes are saved before they are placed, so one that failed is
	 * found here and tried again. Right after the fill nothing can be there yet.
	 */
	private async placePlanned(
		position: ActivePosition,
		size: Decimal,
		waiting: WaitingOrder[] | null,
		justFilled = false,
		hidden = ZERO
	) {
		const { symbol, side } = position;
		const planned = await this.prisma.order.findMany({
			where: {
				positionId: position.id,
				kind: { in: ['TAKE_PROFIT', 'CLOSE'] },
				status: 'NEW',
				exchangeOrderId: null
			},
			orderBy: { id: 'asc' }
		});
		// A take that WEEX refuses is tried less often, a close waits only while
		// it may be the sale that the fills do not show yet
		const due = planned.filter(({ id, price, qty }) => {
			if (!price) {
				const held = hidden.gt(0) && hidden.gte(qty.toString());
				return !held || this.unsent.has(id);
			}
			const tries = this.streak(`planned ${id}`);
			return tries <= CHECKS.placeOften || tries % CHECKS.placeRarely === 0;
		});
		if (!due.length) return;
		const info = await heldInfo(this.exchange, symbol);
		const price = await this.exchange.lastPrice(symbol);
		let left = size;
		for (const row of due) {
			const { id, clientOrderId, price: target, qty: wanted } = row;
			// Only the list can tell that a take is already there
			if (target && !waiting) continue;
			const part = Decimal.min(wanted.toString(), left);
			const qty = formatQty(part, info.quantityPrecision);
			try {
				let orderId = justFilled
					? null
					: (waiting?.find(item => item.clientId === clientOrderId)?.id ??
						(await this.exchange.findOrder(symbol, clientOrderId)));
				if (!orderId && part.lt(info.minQty)) {
					await this.prisma.order.update({
						where: { id },
						data: { status: 'CANCELED' }
					});
					continue;
				}
				if (!orderId && target && isTighter(side, target.toString(), price)) {
					orderId = await this.exchange.placeTakeProfit({
						symbol,
						side,
						triggerPrice: roundPrice(
							target.toString(),
							info.pricePrecision
						).toString(),
						qty,
						clientOrderId
					});
				}
				if (!orderId && !justFilled) {
					orderId = await this.findSale(position, row);
				}
				if (!orderId) {
					this.unsent.delete(id);
					orderId = await this.exchange.closePosition(
						symbol,
						side,
						qty,
						clientOrderId
					);
					left = left.minus(qty);
					if (target) this.soldTakes.add(id);
				}
				await this.prisma.order.update({
					where: { id },
					data: { exchangeOrderId: orderId }
				});
			} catch (error) {
				const what = target
					? `take ${qty} at ${Number(target)} is not placed`
					: `${qty} is not closed by market`;
				await this.notifier.alert(
					`planned ${position.id}`,
					`⚠️ ${symbol}: ${what} (${reason(error)}), the bot will try again`
				);
			}
		}
	}

	/** A sale whose answer was lost can be in the fills before the order list */
	private async findSale(
		position: ActivePosition,
		{ id, qty, createdAt }: { id: number; qty: Num; createdAt: Date }
	) {
		const { id: positionId, symbol, side, slOrderId } = position;
		const orders = await this.prisma.order.findMany({ where: { positionId } });
		const known = [slOrderId, ...orders.map(order => order.exchangeOrderId)];
		const sold = new Map<string, Decimal>();
		for (const fill of await this.fillsOf(position)) {
			const closes =
				fill.positionSide === side &&
				fill.side === (side === 'LONG' ? 'SELL' : 'BUY');
			if (!closes || known.includes(fill.orderId)) continue;
			if (fill.time < createdAt.getTime() - CLOCK_SKEW_MS) continue;
			const sum = sold.get(fill.orderId) ?? ZERO;
			sold.set(fill.orderId, sum.plus(fill.qty));
		}
		for (const [orderId, sum] of sold) {
			if (!sum.eq(qty.toString())) continue;
			// It can be the sale of another row whose answer was lost too
			const sale = await this.exchange.order(symbol, orderId).catch(() => null);
			const other = orders.some(
				order => order.id !== id && order.clientOrderId === sale?.clientId
			);
			if (!other) return orderId;
		}
		return null;
	}

	/** WEEX can cancel a market close on an empty book, then it is sent again */
	private async checkCloses({ id: positionId, symbol }: ActivePosition) {
		const sent = await this.prisma.order.findMany({
			where: {
				positionId,
				OR: [{ kind: 'CLOSE' }, { id: { in: [...this.soldTakes] } }],
				status: 'NEW',
				exchangeOrderId: { not: null }
			}
		});
		for (const { id, exchangeOrderId } of sent) {
			// WEEX may not know an old order, the rest of the check goes on
			const state = await this.exchange
				.order(symbol, exchangeOrderId!)
				.catch(() => null);
			if (!state || !ENDED.includes(state.status)) continue;
			const save = (data: Prisma.OrderUpdateInput) =>
				this.prisma.order.update({ where: { id }, data });
			if (state.status === 'FILLED') {
				await save({ status: 'FILLED' });
			} else if (!state.executedQty) {
				await save({
					exchangeOrderId: null,
					clientOrderId: clientId(positionId, `c${id}`)
				});
				await this.notifier.alert(
					`unfilled ${positionId}`,
					`⚠️ ${symbol}: WEEX cancelled the market close with nothing filled, the bot sends it again`
				);
			}
		}
	}

	private fee(takerFee?: number) {
		return Math.max(this.config.risk.feeRate, takerFee ?? 0);
	}

	/** Saves a close by market, false when one is already waiting */
	private async planClose(position: ActivePosition, qty: Decimal) {
		const waiting = await this.prisma.order.findFirst({
			where: {
				positionId: position.id,
				kind: 'CLOSE',
				status: 'NEW',
				exchangeOrderId: null
			}
		});
		if (waiting) return false;
		const { id } = await this.prisma.order.create({
			data: plannedOrder(position.id, 'CLOSE', qty.toString())
		});
		this.unsent.add(id);
		return true;
	}

	/** What WEEX bought and sold on this coin since the entry */
	private async fillsOf(position: ActivePosition) {
		try {
			const all = await this.exchange.fills(
				position.symbol,
				position.createdAt.getTime() - 60_000
			);
			// An earlier trade on this coin may have closed a moment ago
			const opened = Math.min(
				...all
					.filter(fill => fill.orderId === position.entryOrderId)
					.map(fill => fill.time)
			);
			return all.filter(fill => fill.time >= opened);
		} catch (error) {
			this.logger.warn(`${position.symbol}: fills not read: ${reason(error)}`);
			return [];
		}
	}

	/** The exact result by WEEX fills, null while they do not add up */
	private async settle(position: ActivePosition, qty: Num, closed: Num = qty) {
		const fills = await this.fillsOf(position);
		const settled = settleFromFills(position.side, fills, qty, closed);
		return { fills, settled };
	}

	/** Fills carry the id of the stop, take or market order that made them */
	private toMoney(this: void, sale: { price: Decimal; net: Decimal }) {
		return {
			price: Number(sale.price.toPrecision(8)),
			usd: sale.net.toNumber()
		};
	}

	private markFilled(positionId: number, fills: Fill[]) {
		const ids = [...new Set(fills.map(fill => fill.orderId))];
		return this.prisma.order.updateMany({
			where: { positionId, exchangeOrderId: { in: ids } },
			data: { status: 'FILLED' }
		});
	}

	/** On a thin coin a market close can fill only in part, this closes the rest */
	private async planRest(positionId: number, fills: Fill[]) {
		const orders = await this.prisma.order.findMany({
			where: { positionId, kind: 'CLOSE', status: 'NEW' }
		});
		const rest = orders.reduce((total, order) => {
			const mine = fills.filter(fill => fill.orderId === order.exchangeOrderId);
			if (!mine.length) return total;
			const closed = mine.reduce((sum, fill) => sum.plus(fill.qty), ZERO);
			return total.plus(order.qty.toString()).minus(closed);
		}, ZERO);
		return rest.gt(0)
			? [plannedOrder(positionId, 'CLOSE', rest.toString())]
			: [];
	}

	private async checkOpen(
		position: ActivePosition,
		live: LivePosition | undefined,
		waiting: WaitingOrder[] | null
	) {
		const entry = position.entryPrice?.toString() ?? 0;
		const qty = new Decimal(position.qty.toString());
		const remaining = new Decimal(position.remainingQty.toString());
		if (!live) return this.onGone(position, entry, qty, remaining);
		this.streaks.delete(`gone ${position.id}`);

		if (remaining.lt(live.size)) {
			await this.notifier.alert(
				`added ${position.id}`,
				`ℹ️ ${position.symbol}: WEEX holds ${live.size}, the bot opened only ${remaining.toString()}. It manages only its own part: the stop and the takes do not cover the rest, and the bot does not see a take that fills until the size is back`,
				DAY_MS
			);
		}
		const size = Decimal.min(live.size, remaining);
		const stopPrice = await this.placeWaitingStop(
			position,
			waiting
				? await this.guardStop(position, live.size, waiting)
				: Number(position.stopPrice)
		);
		let hidden = ZERO;
		if (size.lt(remaining)) {
			await this.onPart(position, size, stopPrice);
			// Something was sold that the fills do not show yet, it can be a close
			const checks = this.streaks.get(`part ${position.id}`) ?? 0;
			if (checks > 0 && checks <= CHECKS.error) hidden = remaining.minus(size);
		} else if (
			position.status === 'OPEN' &&
			remaining.lt(qty) &&
			Number(position.pnlUsd) > 0
		) {
			await this.breakevenAgain(position, stopPrice);
		}
		if (size.eq(remaining)) await this.checkCloses(position);
		await this.placePlanned(position, size, waiting, false, hidden);
		if (waiting) await this.returnTakes(position, waiting);
	}

	/** A close of a part that stopped half way, its takes come back */
	private async returnTakes(position: ActivePosition, waiting: WaitingOrder[]) {
		const cut = await this.prisma.order.findMany({
			where: { positionId: position.id, status: CANCELING }
		});
		if (!cut.length) return;
		const fills = await this.exchange.fills(
			position.symbol,
			position.createdAt.getTime() - 60_000
		);
		const known = [
			null,
			...waiting.map(item => item.id),
			...fills.map(fill => fill.orderId)
		];
		for (const { id, exchangeOrderId } of cut) {
			await this.prisma.order.update({
				where: { id },
				data: known.includes(exchangeOrderId)
					? { status: 'NEW' }
					: {
							status: 'NEW',
							exchangeOrderId: null,
							clientOrderId: clientId(position.id, `b${id}`)
						}
			});
		}
	}

	/** Makes sure the stop is still on WEEX and returns its price */
	private async guardStop(
		position: ActivePosition,
		size: number,
		waiting: WaitingOrder[]
	) {
		const { symbol, side } = position;
		const key = `stop ${position.id}`;
		const saved = Number(position.stopPrice);
		const save = (data: Prisma.PositionUpdateInput) =>
			this.prisma.position.update({ where: { id: position.id }, data });

		const stop = waiting.find(item => item.id === position.slOrderId);
		if (stop) {
			this.streaks.delete(key);
			if (stop.trigger > 0 && stop.trigger !== saved) {
				this.logger.log(`${symbol}: stop on WEEX is ${stop.trigger}`);
				await save({ stopPrice: stop.trigger });
				return stop.trigger;
			}
			return saved;
		}
		const count = this.streak(key);
		// A stop placed a moment ago may be late in the list: the next one waits,
		// but the price is still watched at every second check
		const early = count < CHECKS.stop;
		if (early && (count > 0 || count % 2)) return saved;

		const other = await this.exchange.findStopLoss(symbol, side);
		if (other) {
			await save({ slOrderId: other.id });
			return saved;
		}
		const bought = openedQty(side, await this.fillsOf(position));
		const shared =
			size > Number(position.remainingQty) ||
			bought.gt(position.qty.toString());
		if (shared) {
			await this.notifier.alert(
				key,
				`🚨 ${symbol}: no stop on WEEX. The position also holds coins you added, so the bot does not touch it, set the stop ${saved} by hand`,
				NO_STOP_EVERY_MS
			);
			return saved;
		}
		const price = await this.exchange.lastPrice(symbol);
		if (!isTighter(side, price, saved)) {
			this.streaks.delete(key);
			if (await this.planClose(position, new Decimal(size))) {
				await this.notifier.alert(
					key,
					`🚨 ${symbol}: no stop on WEEX and the price is already past ${saved}, closing by market`,
					NO_STOP_EVERY_MS
				);
			}
			return saved;
		}
		if (early) return saved;
		try {
			const slOrderId = await this.exchange.placeStopLoss({
				symbol,
				side,
				triggerPrice: String(saved),
				clientOrderId: clientId(position.id, 's')
			});
			await save({ slOrderId });
			// Until this one is seen in the list, the next is placed after a minute
			this.streaks.set(key, CHECKS.stop - CHECKS.placeRarely);
			await this.notifier.send(
				`🛡 ${symbol}: the stop was missing on WEEX, placed again at ${saved}`
			);
		} catch (error) {
			await this.notifier.alert(
				key,
				`🚨 ${symbol}: no stop on WEEX and it could not be placed (${reason(error)}), set ${saved} by hand`,
				NO_STOP_EVERY_MS
			);
		}
		return saved;
	}

	/** A stop the author asked for when the price or WEEX did not allow it */
	private async placeWaitingStop(position: ActivePosition, current: number) {
		const { symbol, side, slOrderId } = position;
		const order = await this.prisma.order.findFirst({
			where: {
				positionId: position.id,
				kind: 'STOP_LOSS',
				status: 'NEW',
				exchangeOrderId: null
			},
			orderBy: { id: 'desc' }
		});
		if (!order || !slOrderId) return current;
		const stop = Number(order.price);
		const save = (data: Prisma.OrderUpdateInput) =>
			this.prisma.order.update({ where: { id: order.id }, data });
		if (!isTighter(side, stop, current)) {
			await save({ status: 'CANCELED' });
			return current;
		}
		const price = await this.exchange.lastPrice(symbol);
		if (!isTighter(side, price, stop)) return current;
		try {
			await this.exchange.moveStop(slOrderId, String(stop));
		} catch (error) {
			await this.notifier.alert(
				`waiting stop ${position.id}`,
				`⚠️ ${symbol}: the stop is still at ${current}, not at ${stop} (${reason(error)}), the bot will try again`
			);
			return current;
		}
		await this.prisma.position.update({
			where: { id: position.id },
			data: { stopPrice: stop }
		});
		await save({ exchangeOrderId: slOrderId });
		await this.notifier.send(`🛡 ${symbol}: stop moved to ${stop}`);
		return stop;
	}

	/** WEEX does not show the position: a stop, a take or a hand closed it */
	private async onGone(
		position: ActivePosition,
		entry: Num,
		qty: Num,
		remaining: Num
	) {
		const { symbol, side } = position;
		const key = `gone ${position.id}`;
		const { fills, settled } = await this.settle(position, qty);
		const sold = settled !== null || isFlat(side, fills);
		if (!sold) {
			const missed = this.streak(key);
			if (missed === CHECKS.unproven) {
				await this.notifier.send(
					`⚠️ ${symbol}: WEEX shows no position, but its trades do not confirm the close. The stop and takes stay on WEEX and the bot keeps looking, check it there`
				);
			}
			if (missed < CHECKS.hidden) return;
		}

		let total = settled?.total;
		let exit = Number(settled?.exit.toPrecision(8));
		if (!total) {
			exit = await this.exchange.lastPrice(symbol);
			const { takerFee } = await heldInfo(this.exchange, symbol);
			total = netPnl(side, entry, exit, remaining, this.fee(takerFee)).plus(
				position.pnlUsd?.toString() ?? 0
			);
		}
		if (sold) {
			await this.exchange
				.cancelProtectOrders(symbol, side)
				.catch(error =>
					this.notifier.send(
						`⚠️ ${symbol}: position closed but some stop/take orders were not cancelled (${reason(error)}), remove them on WEEX`
					)
				);
		}
		const entryPrice = Number(
			new Decimal(settled?.entry ?? entry).toPrecision(8)
		);
		await this.prisma.$transaction([
			this.prisma.position.update({
				where: { id: position.id },
				data: {
					status: 'CLOSED',
					entryPrice,
					qty: qty.toString(),
					remainingQty: 0,
					pnlUsd: total.toDecimalPlaces(8).toString(),
					resultR: total
						.div(position.riskUsd.toString())
						.toDecimalPlaces(4)
						.toString(),
					openedAt: position.openedAt ?? new Date(),
					closedAt: new Date()
				}
			}),
			this.markFilled(position.id, fills),
			this.prisma.order.updateMany({
				where: { positionId: position.id, status: { in: ['NEW', CANCELING] } },
				data: { status: 'CANCELED' }
			})
		]);
		this.streaks.delete(key);
		await this.notifier.sendHtml(
			closeMessage({
				side,
				symbol,
				entry: entryPrice,
				sales: settled
					? sales(side, fills).map(this.toMoney)
					: [{ price: exit, usd: total.toNumber() }],
				exact: settled !== null,
				total: total.toNumber(),
				riskUsd: Number(position.riskUsd),
				heldMs: position.openedAt
					? Date.now() - position.openedAt.getTime()
					: null
			})
		);
		if (sold) return;
		// Without a proof of the close the stop may still protect a live position
		await this.notifier.send(
			`⚠️ ${symbol}: nothing has confirmed the close for half an hour, so the result is an estimate and the bot stops watching. The stop and takes are left on WEEX, remove them if the position is closed`
		);
	}

	private async onPart(
		position: ActivePosition,
		size: Decimal,
		stopPrice: number
	) {
		const { symbol, side } = position;
		const key = `part ${position.id}`;
		const entry = position.entryPrice!.toString();
		const qty = new Decimal(position.qty.toString());
		const closed = new Decimal(position.remainingQty.toString()).minus(size);
		const { fills, settled } = await this.settle(
			position,
			qty,
			qty.minus(size)
		);
		if (!settled && this.streak(key) < CHECKS.unproven) return;
		this.streaks.delete(key);

		const price = await this.exchange.lastPrice(symbol);
		const { takerFee } = await heldInfo(this.exchange, symbol);
		const realized = new Decimal(position.pnlUsd?.toString() ?? 0);
		const partPrice = settled ? lastExit(side, fills, closed) : null;
		const exitPrice = partPrice ? Number(partPrice.toPrecision(8)) : price;
		const total =
			settled?.total ??
			realized.plus(netPnl(side, entry, price, closed, this.fee(takerFee)));
		const data: Prisma.PositionUpdateInput = {
			remainingQty: size.toString(),
			pnlUsd: total.toDecimalPlaces(8).toString()
		};
		let note = '';
		if (position.status === 'OPEN' && isTighter(side, exitPrice, entry)) {
			const moved = await this.toBreakeven(position, price, stopPrice);
			Object.assign(data, moved.data);
			note = moved.note;
		}
		const rest = settled ? await this.planRest(position.id, fills) : [];
		const planned = await this.prisma.order.findMany({
			where: { positionId: position.id, kind: 'TAKE_PROFIT', status: 'NEW' }
		});
		const filled = new Set(fills.map(fill => fill.orderId));
		const takes = planned.filter(
			order => !filled.has(order.exchangeOrderId ?? '')
		);
		const usdAt = (at: Num, part: Num) =>
			netPnl(side, entry, at, part, this.fee(takerFee)).toNumber();
		const stop = Number(data.stopPrice ?? stopPrice);
		const before = qty.minus(position.remainingQty.toString());
		let sum = ZERO;
		const earlier = sales(side, fills).filter(sale => {
			sum = sum.plus(sale.qty);
			return sum.lte(before.mul(1.01));
		});
		await this.prisma.$transaction([
			this.prisma.position.update({ where: { id: position.id }, data }),
			this.markFilled(position.id, fills),
			...rest.map(order => this.prisma.order.create({ data: order }))
		]);
		await this.notifier.sendHtml(
			partMessage({
				side,
				symbol,
				riskUsd: Number(position.riskUsd),
				entry: Number(entry),
				closed: closed.toNumber(),
				total: Number(position.qty),
				price: exitPrice,
				exact: partPrice !== null,
				partUsd: total.minus(realized).toNumber(),
				realized: total.toNumber(),
				earlier: earlier.map(this.toMoney),
				stop,
				stopUsd: usdAt(stop, size),
				takes: keptTakes(
					side,
					takes.map(order => ({
						price: String(order.price),
						qty: order.qty.toString()
					})),
					size
				).map(take => ({
					price: take.price,
					usd: usdAt(take.price, take.qty)
				})),
				// The new stop is in the list of prices already
				note: data.stopPrice ? '' : note
			})
		);
	}

	/**
	 * Moves the stop to breakeven after the first take. The position becomes
	 * TP1_HIT only when that is done, so a failed move is tried again.
	 */
	private async toBreakeven(
		position: ActivePosition,
		price: number,
		stopPrice: number
	): Promise<{ data: Prisma.PositionUpdateInput; note: string }> {
		const { symbol, side, slOrderId } = position;
		const done = { status: 'TP1_HIT' as const };
		if (!position.signal.channel.breakevenAfterTp1) {
			return { data: done, note: '' };
		}
		const entry = position.entryPrice!.toString();
		const info = await heldInfo(this.exchange, symbol);
		const stop = breakevenStop(
			side,
			entry,
			this.fee(info.takerFee),
			price,
			info.pricePrecision
		);
		if (!isTighter(side, stop ?? entry, stopPrice)) {
			return {
				data: done,
				note: `stop stays at ${stopPrice}, it is not worse than breakeven`
			};
		}
		if (!stop || !slOrderId) {
			return {
				data: {},
				note: 'the price is back at the entry, the stop moves to breakeven when it returns'
			};
		}
		try {
			await this.exchange.moveStop(slOrderId, stop.toString());
		} catch (error) {
			return {
				data: {},
				note: `could not move the stop to breakeven (${reason(error)}), the bot will try again`
			};
		}
		return {
			data: { ...done, stopPrice: stop.toString() },
			note: `stop moved to breakeven ${stop.toString()}`
		};
	}

	private async breakevenAgain(position: ActivePosition, stopPrice: number) {
		const price = await this.exchange.lastPrice(position.symbol);
		const { data, note } = await this.toBreakeven(position, price, stopPrice);
		if (!data.status) {
			await this.notifier.alert(
				`breakeven ${position.id}`,
				`⚠️ ${position.symbol}: ${note}`
			);
			return;
		}
		await this.prisma.position.update({ where: { id: position.id }, data });
		if (note) await this.notifier.send(`🛡 ${position.symbol}: ${note}`);
	}
}
