import { closeMessage, fillMessage, partMessage } from './messages';
import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnModuleDestroy
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { TradingLock } from '../common/serial';
import { AppConfig } from '../config/app.config';
import { EXCHANGE, type ExchangeClient } from '../exchange/exchange.types';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
	breakevenPrice,
	formatQty,
	netPnl,
	roundStop,
	roundPrice,
	splitQty,
	settleFromFills,
	lastExit,
	stepFromPrecision,
	takeSplit,
	takesLeft
} from '../risk/risk';
import { NotifierService } from '../telegram/notifier.service';
import { scaleOf, scalePrice } from './symbols';
import { ACTIVE_STATUSES, clientId } from './trading.constants';

type ActivePosition = Prisma.PositionGetPayload<{
	include: { signal: { include: { channel: true } } };
}>;

@Injectable()
export class PositionMonitor
	implements OnApplicationBootstrap, OnModuleDestroy
{
	private readonly logger = new Logger(PositionMonitor.name);
	private timer: NodeJS.Timeout | null = null;
	private running = false;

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
		await Promise.race([
			this.lock.run(async () => undefined),
			new Promise(resolve => setTimeout(resolve, 30_000))
		]);
	}

	async tick() {
		if (this.running) return;
		this.running = true;
		try {
			await this.lock.run(() => this.check());
		} catch (error) {
			const text = (error as Error).message;
			this.logger.error(`tick: ${text}`);
			await this.notifier
				.alert('monitor', `❌ Position check failed: ${text}`)
				.catch(() => undefined);
		} finally {
			this.running = false;
		}
	}

	private async check() {
		const positions = await this.prisma.position.findMany({
			where: { status: { in: ACTIVE_STATUSES }, dryRun: this.config.dryRun },
			include: { signal: { include: { channel: true } } }
		});
		for (const position of positions) {
			try {
				if (position.status === 'PENDING') {
					await this.checkPending(position);
				} else {
					await this.checkOpen(position);
				}
			} catch (error) {
				await this.notifier.alert(
					`position ${position.id}`,
					`⚠️ ${position.symbol} #${position.id}: ${(error as Error).message}`
				);
			}
		}
	}

	private async checkPending(position: ActivePosition) {
		if (!position.entryOrderId) {
			const saved = await this.prisma.order.findFirst({
				where: { positionId: position.id, kind: 'ENTRY' }
			});
			if (saved?.exchangeOrderId) {
				await this.prisma.position.update({
					where: { id: position.id },
					data: { entryOrderId: saved.exchangeOrderId }
				});
				return;
			}
			const ageMin = (Date.now() - position.createdAt.getTime()) / 60000;
			if (ageMin < 2) return;
			await this.prisma.position.update({
				where: { id: position.id },
				data: { status: 'FAILED', remainingQty: 0, closedAt: new Date() }
			});
			await this.notifier.send(
				`🚨 ${position.symbol} #${position.id}: entry order was never saved, marked failed. Check WEEX for an open position`
			);
			return;
		}
		const state = await this.exchange.order(
			position.symbol,
			position.entryOrderId
		);
		if (
			state.status === 'FILLED' ||
			(state.status === 'CANCELED' && state.executedQty > 0)
		) {
			return this.onFilled(position, state.avgPrice, state.executedQty);
		}
		if (['CANCELED', 'REJECTED', 'EXPIRED'].includes(state.status)) {
			await this.prisma.position.update({
				where: { id: position.id },
				data: { status: 'CANCELLED', remainingQty: 0, closedAt: new Date() }
			});
			await this.notifier.send(
				`🚫 ${position.symbol}: entry order ${state.status.toLowerCase()}`
			);
			return;
		}
		const ageMin = (Date.now() - position.createdAt.getTime()) / 60000;
		if (ageMin < this.config.risk.limitOrderTtlMin) return;

		const cancelError = await this.exchange
			.cancelOrder(position.symbol, position.entryOrderId)
			.then(
				() => null,
				(error: Error) => error
			);
		const after = await this.exchange.order(
			position.symbol,
			position.entryOrderId
		);
		if (after.executedQty > 0) {
			return this.onFilled(position, after.avgPrice, after.executedQty);
		}
		if (cancelError && after.status === 'NEW') throw cancelError;
		await this.prisma.position.update({
			where: { id: position.id },
			data: { status: 'CANCELLED', remainingQty: 0, closedAt: new Date() }
		});
		await this.notifier.send(
			`⌛ ${position.symbol}: limit was not filled in ${this.config.risk.limitOrderTtlMin} min, cancelled`
		);
	}

	private async onFilled(
		position: ActivePosition,
		avgPrice: number,
		executedQty: number
	) {
		const info = await this.exchange.symbolInfo(position.symbol);
		if (!info) throw new Error('symbol info is missing');
		let live = await this.exchange.position(position.symbol, position.side);
		if (!live) {
			await new Promise(resolve => setTimeout(resolve, 2000));
			live = await this.exchange.position(position.symbol, position.side);
		}
		if (!live) return this.closedBeforeWatch(position, avgPrice, executedQty);
		const entryPrice =
			avgPrice ||
			live?.entryPrice ||
			(await this.exchange.lastPrice(position.symbol));
		const qty = new Decimal(
			live?.size || executedQty || position.qty.toString()
		);
		const fee = this.fee(info.takerFee);
		const scale = scaleOf(position.symbol, position.signal.symbol);
		const last = await this.exchange.lastPrice(position.symbol);
		let stop = Number(position.stopPrice);
		const stopValid = (value: number) =>
			position.side === 'LONG' ? value < last : value > last;
		if (!stopValid(stop)) {
			const original = scalePrice(Number(position.signal.stop), scale);
			await this.notifier.send(
				`⚠️ ${position.symbol}: stop ${stop} is already past the price ${last} after the fill, using the signal stop ${original}`
			);
			stop = original;
		}
		const stopTrigger = roundStop(
			position.side,
			stop,
			info.pricePrecision
		).toString();

		let slOrderId = await this.exchange.findStopLoss(
			position.symbol,
			position.side
		);
		if (slOrderId) {
			const trigger = stopTrigger;
			await this.exchange
				.moveStop(slOrderId, trigger)
				.catch(error =>
					this.notifier.send(
						`⚠️ ${position.symbol}: could not set the stop to ${trigger} (${(error as Error).message}), it stays where it was`
					)
				);
		}
		if (!slOrderId) {
			try {
				slOrderId = await this.exchange.placeStopLoss({
					symbol: position.symbol,
					side: position.side,
					triggerPrice: stopTrigger,
					clientOrderId: clientId(position.id, 's')
				});
			} catch (error) {
				await this.notifier.send(
					`🚨 ${position.symbol}: could not place stop (${(error as Error).message}), closing now`
				);
				await this.exchange.closePosition(
					position.symbol,
					position.side,
					qty.toString(),
					clientId(position.id, 'c')
				);
				const exit = await this.exchange.lastPrice(position.symbol);
				const total = netPnl(position.side, entryPrice, exit, qty, fee);
				await this.prisma.position.update({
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
						openedAt: new Date(),
						closedAt: new Date()
					}
				});
				return;
			}
		}

		await this.prisma.order.updateMany({
			where: { positionId: position.id, kind: 'ENTRY' },
			data: { status: 'FILLED' }
		});
		await this.prisma.position.update({
			where: { id: position.id },
			data: {
				status: 'OPEN',
				entryPrice,
				qty: qty.toString(),
				remainingQty: qty.toString(),
				slOrderId,
				stopPrice: stopTrigger,
				openedAt: new Date()
			}
		});

		const targets = ((position.signal.targets as number[]) ?? []).map(target =>
			scalePrice(target, scale)
		);
		const custom = position.signal.channel.takeSplit as number[] | null;
		const parts = splitQty(
			qty,
			takeSplit(targets.length, custom),
			stepFromPrecision(info.quantityPrecision),
			info.minQty
		);
		const placed: { qty: string; price: number }[] = [];
		for (const [index, part] of parts.entries()) {
			const target = targets[index];
			if (target === undefined || part.lte(0)) continue;
			const tpClientId = clientId(position.id, `t${index + 1}`);
			try {
				const orderId = await this.exchange.placeTakeProfit({
					symbol: position.symbol,
					side: position.side,
					triggerPrice: roundPrice(target, info.pricePrecision).toString(),
					qty: formatQty(part, info.quantityPrecision),
					clientOrderId: tpClientId
				});
				await this.prisma.order.create({
					data: {
						positionId: position.id,
						kind: 'TAKE_PROFIT',
						exchangeOrderId: orderId,
						clientOrderId: tpClientId,
						price: target,
						qty: part.toString(),
						status: 'NEW'
					}
				});
				placed.push({ qty: part.toString(), price: target });
			} catch (error) {
				await this.notifier.send(
					`⚠️ ${position.symbol}: take ${index + 1} failed, ${(error as Error).message}`
				);
			}
		}

		await this.notifier.sendHtml(
			fillMessage({
				side: position.side,
				symbol: position.symbol,
				entry: Number(entryPrice),
				qty: qty.toString(),
				stop: Number(position.stopPrice),
				takes: placed
			})
		);
	}

	private fee(takerFee?: number) {
		return Math.max(this.config.risk.feeRate, takerFee ?? 0);
	}

	private async closedBeforeWatch(
		position: ActivePosition,
		avgPrice: number,
		executedQty: number
	) {
		const entry = avgPrice || Number(position.entryPrice ?? 0);
		const qty = new Decimal(executedQty || position.qty.toString());
		const exit = Number(position.stopPrice);
		const fee = this.fee(
			(await this.exchange.symbolInfo(position.symbol))?.takerFee
		);
		const total = entry
			? netPnl(position.side, entry, exit, qty, fee)
			: new Decimal(0);
		await this.prisma.position.update({
			where: { id: position.id },
			data: {
				status: 'CLOSED',
				entryPrice: entry || null,
				qty: qty.toString(),
				remainingQty: 0,
				pnlUsd: total.toDecimalPlaces(8).toString(),
				resultR: total
					.div(position.riskUsd.toString())
					.toDecimalPlaces(4)
					.toString(),
				openedAt: new Date(),
				closedAt: new Date()
			}
		});
		await this.notifier.send(
			`⚠️ ${position.symbol}: entry filled but the position is already gone, most likely the stop hit right away. Recorded as a loss at the stop, check WEEX`
		);
	}

	private async settle(position: ActivePosition, closed?: Decimal) {
		if (!this.exchange.fills) return null;
		const since = position.createdAt.getTime() - 60_000;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const fills = await this.exchange.fills(position.symbol, since);
				const settled = settleFromFills(
					position.side,
					fills,
					position.qty.toString(),
					closed?.toString()
				);
				if (settled) return { ...settled, fills };
			} catch (error) {
				this.logger.warn(
					`${position.symbol}: fills not read: ${(error as Error).message}`
				);
				return null;
			}
			await new Promise(resolve => setTimeout(resolve, 2000));
		}
		return null;
	}

	private async markTakes(position: ActivePosition, exit: number) {
		const orders = await this.prisma.order.findMany({
			where: { positionId: position.id, kind: 'TAKE_PROFIT' },
			orderBy: { id: 'asc' }
		});
		const filled = new Decimal(position.qty.toString()).minus(
			position.remainingQty.toString()
		);
		const takes = takesLeft(
			orders.map(order => ({
				id: order.id,
				exchangeOrderId: order.exchangeOrderId,
				price: order.price?.toString() ?? null,
				qty: order.qty.toString(),
				canceled: order.status === 'CANCELED'
			})),
			filled
		);
		for (const take of takes) {
			if (take.canceled) continue;
			const price = Number(take.price ?? 0);
			const reached =
				price > 0 &&
				(position.side === 'LONG'
					? exit >= price * 0.999
					: exit <= price * 1.001);
			await this.prisma.order.update({
				where: { id: take.id },
				data: { status: take.done || reached ? 'FILLED' : 'CANCELED' }
			});
		}
	}

	private async checkOpen(position: ActivePosition) {
		if (!position.entryPrice) return;
		const live = await this.exchange.position(position.symbol, position.side);
		const remaining = new Decimal(position.remainingQty.toString());
		const entry = position.entryPrice.toString();
		const price = await this.exchange.lastPrice(position.symbol);
		const realized = new Decimal(position.pnlUsd?.toString() ?? 0);
		const info = await this.exchange.symbolInfo(position.symbol);
		const fee = this.fee(info?.takerFee);

		if (!live || live.size <= 0) {
			const settled = await this.settle(position);
			const total =
				settled?.total ??
				realized.plus(netPnl(position.side, entry, price, remaining, fee));
			const exit = settled ? Number(settled.exit.toPrecision(8)) : price;
			const resultR = total.div(position.riskUsd.toString());
			await this.exchange
				.cancelProtectOrders(position.symbol, position.side)
				.catch(error =>
					this.notifier.send(
						`⚠️ ${position.symbol}: position closed but some stop/take orders were not cancelled (${(error as Error).message}), remove them on WEEX`
					)
				);
			await this.prisma.position.update({
				where: { id: position.id },
				data: {
					status: 'CLOSED',
					remainingQty: 0,
					pnlUsd: total.toDecimalPlaces(8).toString(),
					resultR: resultR.toDecimalPlaces(4).toString(),
					closedAt: new Date()
				}
			});
			await this.markTakes(position, exit);
			await this.notifier.sendHtml(
				closeMessage({
					side: position.side,
					symbol: position.symbol,
					entry: Number(entry),
					exit,
					exact: settled !== null,
					total: total.toNumber(),
					riskUsd: Number(position.riskUsd),
					heldMs: position.openedAt
						? Date.now() - position.openedAt.getTime()
						: null
				})
			);
			return;
		}

		const size = new Decimal(live.size);
		if (size.gte(remaining)) return;

		const closed = remaining.minus(size);
		const settled = await this.settle(
			position,
			new Decimal(position.qty.toString()).minus(size)
		);
		const partPrice = settled
			? lastExit(position.side, settled.fills, closed)
			: null;
		const exitPrice = partPrice ? Number(partPrice.toPrecision(8)) : price;
		const total =
			settled?.total ??
			realized.plus(netPnl(position.side, entry, price, closed, fee));
		const partPnl = total.minus(realized);
		const data: Prisma.PositionUpdateInput = {
			remainingQty: size.toString(),
			pnlUsd: total.toDecimalPlaces(8).toString()
		};
		const inProfit =
			position.side === 'LONG'
				? exitPrice > Number(entry)
				: exitPrice < Number(entry);
		let note = '';

		if (position.status === 'OPEN' && inProfit) {
			data.status = 'TP1_HIT';
			if (position.signal.channel.breakevenAfterTp1 && position.slOrderId) {
				const precision = info?.pricePrecision ?? 8;
				const be = roundStop(
					position.side,
					breakevenPrice(position.side, entry, fee),
					precision
				);
				const beValid = position.side === 'LONG' ? be.lt(price) : be.gt(price);
				const trigger = (
					beValid ? be : roundStop(position.side, entry, precision)
				).toString();
				try {
					await this.exchange.moveStop(position.slOrderId, trigger);
					data.stopPrice = trigger;
					note = `stop moved to breakeven ${trigger}`;
				} catch (error) {
					note = `could not move stop: ${(error as Error).message}`;
				}
			}
		}
		await this.prisma.position.update({ where: { id: position.id }, data });
		await this.notifier.sendHtml(
			partMessage({
				side: position.side,
				symbol: position.symbol,
				closed: closed.toNumber(),
				total: Number(position.qty),
				left: size.toNumber(),
				price: exitPrice,
				exact: partPrice !== null,
				partPnl: partPnl.toNumber(),
				realized: total.toNumber(),
				riskUsd: Number(position.riskUsd),
				note
			})
		);
	}
}
