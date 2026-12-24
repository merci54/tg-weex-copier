import { openMessage } from './messages';
import {
	BadGatewayException,
	ConflictException,
	Inject,
	Injectable,
	Logger,
	NotFoundException
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { reason } from '../common/reason';
import { AppConfig } from '../config/app.config';
import {
	SIGNAL_PARSED,
	UPDATE_PARSED,
	type SignalParsedEvent,
	type UpdateParsedEvent
} from '../common/events';
import {
	EXCHANGE,
	type ExchangeClient,
	type SymbolInfo,
	type WaitingOrder
} from '../exchange/exchange.types';
import { isRefused } from '../exchange/weex.client';
import type { Prisma, SignalStatus } from '../generated/prisma/client';
import type { ParsedSignal, ParsedUpdate, Side } from '../parser/signal.types';
import { splitTargets, validateSignal } from '../parser/signal.validator';
import { PrismaService } from '../prisma/prisma.service';
import {
	breakevenStop,
	formatQty,
	chooseLeverage,
	cutTakes,
	isTighter,
	netPnl,
	numberTakes,
	roundStop,
	riskAmount,
	percentQty,
	roundDown,
	positionSize,
	roundPrice,
	splitQty,
	stepFromPrecision,
	takeSplit
} from '../risk/risk';
import { SettingsService } from '../signals/settings.service';
import { money } from '../telegram/bot.format';
import { NotifierService } from '../telegram/notifier.service';
import {
	heldInfo,
	markets,
	sameCoin,
	scaleOf,
	scalePrice,
	scaleSignal
} from './symbols';
import {
	ACTIVE_STATUSES,
	BY_HAND,
	CANCELING,
	clientId,
	isOurs,
	plannedOrder,
	RISK_TOLERANCE
} from './trading.constants';

/** A signal completed long after it was posted needs this way to its first take */
const LATE_MIN_R = 0.5;

/** What a fix without a take or a percent closes */
const PART = 0.4;

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Target {
	id: number;
	symbol: string;
	side: Side;
	status: string;
	entryPrice: unknown;
	signal: { symbol: string; entry: unknown };
}

@Injectable()
export class TradingService {
	private readonly logger = new Logger(TradingService.name);

	constructor(
		private readonly config: AppConfig,
		private readonly prisma: PrismaService,
		@Inject(EXCHANGE) private readonly exchange: ExchangeClient,
		private readonly settings: SettingsService,
		private readonly notifier: NotifierService
	) {}

	/** A status that was not saved must not hide a trade that is open */
	private async mark(
		signalId: number,
		status: SignalStatus,
		skipReason?: string
	) {
		await this.prisma.signal
			.update({ where: { id: signalId }, data: { status, skipReason } })
			.catch(error =>
				this.logger.error(
					`Signal #${signalId} is not marked ${status}: ${reason(error)}`
				)
			);
	}

	async lossToday() {
		const start = new Date();
		start.setHours(0, 0, 0, 0);
		const result = await this.prisma.position.aggregate({
			where: {
				dryRun: this.config.dryRun,
				OR: [
					{ status: 'CLOSED', closedAt: { gte: start } },
					// A part closed at a loss. An open profit may still be given back
					{
						status: { in: ACTIVE_STATUSES },
						openedAt: { gte: start },
						pnlUsd: { lt: 0 }
					}
				]
			},
			_sum: { pnlUsd: true }
		});
		const pnl = Number(result._sum.pnlUsd ?? 0);
		return pnl < 0 ? -pnl : 0;
	}

	/** A pause does not cancel them, so they can still open a trade */
	async waitingLimits() {
		const limits = await this.prisma.position.findMany({
			where: {
				status: 'PENDING',
				entryPrice: { not: null },
				dryRun: this.config.dryRun
			},
			orderBy: { id: 'asc' }
		});
		return limits.map(item => item.symbol);
	}

	@OnEvent(SIGNAL_PARSED, { async: true, promisify: true })
	async onSignal(event: SignalParsedEvent) {
		const { signalId, signal, text } = event;
		try {
			const why = await this.open(event);
			if (!why) return;
			await this.notifier.send(
				`⏭ ${signal.symbol}: skipped, ${why}\n\n${text}`
			);
			await this.mark(signalId, 'SKIPPED', why);
		} catch (error) {
			const why = reason(error);
			this.logger.error(`Signal #${signalId}: ${why}`);
			await this.notifier.send(
				`❌ ${signal.symbol}: not opened, ${why}\n\n${text}`
			);
			await this.mark(signalId, 'FAILED', why);
		}
	}

	/** Returns why the signal is skipped, nothing when it is not */
	private async open({
		signalId,
		topic,
		postedAt,
		completedAt,
		signal: raw
	}: SignalParsedEvent): Promise<string | void> {
		const risk = this.config.risk;
		if (await this.settings.isPaused()) return 'bot is paused';

		const minutesSince = (date: Date) => (Date.now() - date.getTime()) / 60000;
		const ageMin = minutesSince(completedAt);
		if (ageMin > risk.maxSignalAgeMin) {
			return `signal is ${ageMin.toFixed(1)} min old`;
		}

		const market =
			(await this.findMarket(raw.symbol)) ??
			(await this.findManualMarket(raw.symbol));
		if (!market) {
			const why = await this.exchange.whyNotTradable?.(`${raw.symbol}USDT`);
			return why ?? 'not traded on WEEX';
		}
		const { symbol, info, manual } = market;
		const scaled = scaleSignal(raw, market.scale);

		const price = await this.exchange.lastPrice(symbol);
		const { near, far } = splitTargets(scaled, price);
		const signal = { ...scaled, targets: near };
		const invalid = validateSignal(signal, price, risk.maxStopDistancePct);
		if (invalid) return invalid;

		const active = await this.prisma.position.findMany({
			where: { status: { in: ACTIVE_STATUSES }, dryRun: this.config.dryRun }
		});
		if (!manual && active.some(position => position.symbol === symbol)) {
			return 'position on this symbol is already open';
		}
		if (!manual && active.length >= risk.maxOpenPositions) {
			return `already ${active.length} open positions`;
		}
		const loss = await this.lossToday();
		if (loss >= risk.dailyLossLimitUsd) {
			return `daily loss limit reached ($${loss.toFixed(2)})`;
		}

		const useMarket =
			signal.entry === null ||
			(Math.abs(price - signal.entry) / signal.entry) * 100 <=
				risk.entryTolerancePct;
		const entry = useMarket ? price : signal.entry!;
		if (minutesSince(postedAt) > risk.maxSignalAgeMin) {
			const way = Math.min(...signal.targets.map(to => Math.abs(to - entry)));
			const left = way / Math.abs(entry - signal.stop);
			if (left < LATE_MIN_R) {
				return `the author completed it late, only ${left.toFixed(1)}R is left to the first target`;
			}
		}
		const fee = Math.max(risk.feeRate, info.takerFee);
		const [{ available }, held, waiting] = await Promise.all([
			this.exchange.balance(),
			manual ? [] : this.exchange.positions(),
			manual ? [] : this.leftOrders(symbol)
		]);
		if (held.some(item => item.symbol === symbol)) {
			return 'WEEX already has a position on this symbol that the bot did not open';
		}
		const riskUsd = riskAmount({
			pct: risk.riskPerTradePct,
			usd: risk.riskPerTradeUsd,
			balance: available,
			topicUsd: topic === null ? undefined : risk.riskByTopic.get(topic)
		});
		if (riskUsd <= 0) {
			return 'no balance to risk';
		}
		const size = positionSize({
			entry,
			stop: signal.stop,
			riskUsd,
			feeRate: fee,
			qtyStep: stepFromPrecision(info.quantityPrecision),
			minQty: info.minQty
		});
		if (size.tooSmall) {
			return `the smallest order on WEEX is ${info.minQty}, it loses $${size.lossAtStop.toFixed(2)} at the stop, the risk is $${riskUsd}`;
		}
		if (!manual && info.maxQty && size.qty.gt(info.maxQty)) {
			return `size ${size.qty.toString()} is above the WEEX maximum ${info.maxQty}`;
		}

		const leverage = chooseLeverage({
			entry,
			stop: signal.stop,
			qty: size.qty,
			availableUsd: available,
			maxMarginShare: risk.maxMarginShare,
			maxLeverage: Math.min(risk.maxLeverage, info.maxLeverage),
			coinMaxLeverage: info.maxLeverage,
			freeSlots: Math.max(1, risk.maxOpenPositions - active.length)
		});
		if (!leverage.ok) return leverage.reason;

		const qty = formatQty(size.qty, info.quantityPrecision);
		const card = {
			side: signal.side,
			symbol,
			leverage: leverage.leverage,
			market: useMarket,
			entry,
			stop: signal.stop,
			atStop: -size.lossAtStop.toNumber(),
			qty,
			riskUsd,
			margin: leverage.margin.toNumber(),
			takes: await this.takesOf(signalId, signal, entry, size.qty, fee, info),
			note:
				[
					raw.ignored &&
						`target ${raw.ignored.join(', ')} is on the wrong side of the stop and left out`,
					far.length && `target ${far.join(', ')} is out of reach and left out`
				]
					.filter(Boolean)
					.join('\n') || undefined
		};
		if (manual) {
			await this.notifier.sendHtml(openMessage({ ...card, manual: true }));
			await this.mark(signalId, 'SKIPPED', BY_HAND);
			return;
		}
		if (far.length) {
			const targets = raw.targets.filter(
				(_, index) => !far.includes(scaled.targets[index]!)
			);
			await this.prisma.signal.update({
				where: { id: signalId },
				data: { targets }
			});
		}
		await this.removeLeft(symbol, waiting);
		const position = await this.prisma.position.create({
			data: {
				signalId,
				symbol,
				side: signal.side,
				qty,
				remainingQty: qty,
				entryPrice: useMarket ? null : entry,
				stopPrice: signal.stop,
				leverage: leverage.leverage,
				riskUsd,
				dryRun: this.config.dryRun
			}
		});

		const clientOrderId = clientId(position.id, 'e');
		const order = await this.prisma.order.create({
			data: {
				positionId: position.id,
				kind: 'ENTRY',
				clientOrderId,
				price: useMarket ? null : entry,
				qty,
				status: 'NEW'
			}
		});
		let placing = false;
		try {
			await this.exchange.setLeverage(symbol, leverage.leverage);
			placing = true;
			const orderId = await this.exchange.placeEntry({
				symbol,
				side: signal.side,
				qty,
				type: useMarket ? 'MARKET' : 'LIMIT',
				price: useMarket
					? undefined
					: roundPrice(entry, info.pricePrecision).toString(),
				stopPrice: roundPrice(signal.stop, info.pricePrecision).toString(),
				clientOrderId
			});
			await this.prisma.$transaction([
				this.prisma.order.update({
					where: { id: order.id },
					data: { exchangeOrderId: orderId }
				}),
				this.prisma.position.update({
					where: { id: position.id },
					data: { entryOrderId: orderId }
				})
			]);
		} catch (error) {
			if (!placing || isRefused(error)) {
				await this.prisma.$transaction([
					this.prisma.order.update({
						where: { id: order.id },
						data: { status: 'REJECTED' }
					}),
					this.prisma.position.update({
						where: { id: position.id },
						data: { status: 'FAILED', remainingQty: 0, closedAt: new Date() }
					})
				]);
				throw error;
			}
			card.note = `no clear answer about the entry (${reason(error)}), the bot is looking for the order on WEEX`;
		}

		await this.mark(signalId, 'OPENED');
		await this.notifier.sendHtml(openMessage(card));
	}

	/** The takes the bot will place after the fill, for the message only */
	private async takesOf(
		signalId: number,
		{ side, targets }: ParsedSignal,
		entry: number,
		qty: Decimal,
		fee: number,
		info: SymbolInfo
	) {
		const saved = await this.prisma.signal
			.findUnique({ where: { id: signalId }, include: { channel: true } })
			.catch(() => null);
		const percents = takeSplit(
			targets.length,
			saved?.channel.takeSplit as number[] | null | undefined
		);
		const step = stepFromPrecision(info.quantityPrecision);
		const parts = splitQty(qty, percents, step, info.minQty);
		return targets.flatMap((price, index) => {
			const part = parts[index];
			if (!part || part.lte(0)) return [];
			return [{ price, usd: netPnl(side, entry, price, part, fee).toNumber() }];
		});
	}

	/** Stops and takes an earlier trade of the bot left on this coin */
	private async leftOrders(symbol: string) {
		try {
			const waiting = await this.exchange.waitingOrders();
			return waiting.filter(
				item => item.symbol === symbol && isOurs(item.clientId)
			);
		} catch (error) {
			this.logger.warn(`${symbol}: old orders not read: ${reason(error)}`);
			return [];
		}
	}

	private async removeLeft(symbol: string, orders: WaitingOrder[]) {
		for (const { id, trigger } of orders) {
			await this.exchange
				.cancelAlgo(id)
				.catch(error =>
					this.notifier.send(
						`⚠️ ${symbol}: an old order at ${trigger} is still on WEEX (${reason(error)}), remove it by hand`
					)
				);
		}
	}

	@OnEvent(UPDATE_PARSED, { async: true, promisify: true })
	async onUpdate(event: UpdateParsedEvent) {
		try {
			await this.applyUpdate(event);
		} catch (error) {
			const why = reason(error);
			this.logger.error(`Update ${event.update.action}: ${why}`);
			await this.notifier.send(
				`❌ ${event.update.action} failed: ${why}\n\n${event.text}`
			);
		}
	}

	private async applyUpdate(event: UpdateParsedEvent) {
		const { update, text, signalId, before } = event;
		const positions = await this.findPositions(event);
		if (positions.length > 1 && !update.all) {
			await this.notifier.send(
				`⚠️ Channel update "${update.action}" matches ${positions.length} positions, do it by hand\n\n${text}`
			);
			return;
		}
		if (update.all) await this.nameOthers(event, positions);
		for (const position of positions) {
			const run = (work: Promise<unknown>, what: string = update.action) =>
				work.catch(error =>
					this.notifier.send(`❌ ${position.symbol} ${what}: ${reason(error)}`)
				);
			const late =
				update.action !== 'CLOSE' &&
				(update.partial ||
					update.action === 'BREAKEVEN' ||
					(before === null && this.isPastEntry(position, update)));
			if (position.status === 'PENDING' && late) {
				await run(
					this.close(
						position.id,
						'the author is already taking profit, it is late to enter',
						true
					)
				);
				await run(this.keepStop(position, update));
				continue;
			}
			if (update.partial && update.action !== 'CLOSE') {
				await run(
					this.closePart(
						position.id,
						update.percent,
						update.take,
						update.ofInitial,
						update.unsure
					),
					'the part is not closed'
				);
			}
			await run(this.act(position, update, text, before));
		}
	}

	/** A stop there means that the author is in the trade and in profit */
	private isPastEntry(position: Target, { action, price }: ParsedUpdate) {
		const { symbol, side, entryPrice, signal } = position;
		if (action !== 'MOVE_STOP' || price === null || !entryPrice) return false;
		const stop = scalePrice(price, scaleOf(symbol, signal.symbol));
		return !isTighter(side, Number(entryPrice), stop);
	}

	private openTrades(where: Prisma.PositionWhereInput): Promise<Target[]> {
		return this.prisma.position.findMany({
			where: {
				...where,
				status: { in: ACTIVE_STATUSES },
				dryRun: this.config.dryRun
			},
			orderBy: { createdAt: 'desc' },
			include: { signal: { select: { symbol: true, entry: true } } }
		});
	}

	/** A post about one trade must not close or change every other */
	private async nameOthers(
		{ channelId, topic, update, text }: UpdateParsedEvent,
		changed: Target[]
	) {
		const open = await this.openTrades({ signal: { channelId, topic } });
		const others = open.filter(({ id }) => !changed.some(own => own.id === id));
		if (!others.length) return;
		const names = (list: Target[]) => list.map(item => item.symbol).join(', ');
		await this.notifier.send(
			`⚠️ Channel says "${update.action}" about all trades, the bot changes ${changed.length ? `only ${names(changed)}` : 'nothing'}. Check by hand: ${names(others)}\n\n${text}`
		);
	}

	/** The positions an update is about, for an unclear one only tells the user */
	private async findPositions({
		channelId,
		topic,
		signalId,
		update,
		text
	}: UpdateParsedEvent): Promise<Target[]> {
		const { action, symbol, all } = update;
		const inTopic = { signal: { channelId, topic } };
		const onCoin = (coin: string) =>
			this.openTrades({
				...inTopic,
				symbol: { in: markets(coin).map(market => market.symbol) }
			});

		if (signalId === null) {
			const named = symbol ? await onCoin(symbol) : [];
			if (named.length) return named;
			if (symbol && all) return [];
			const open = await this.openTrades(inTopic);
			if (all || !open.length) return open;
			await this.notifier.send(
				`⚠️ Channel says "${action}" without replying to a signal, check it by hand\n\n${text}`
			);
			return [];
		}

		const signal = await this.prisma.signal.findUnique({
			where: { id: signalId },
			include: { position: true }
		});
		if (!signal) return [];
		if (symbol && !sameCoin(symbol, signal.symbol)) {
			const named = await onCoin(symbol);
			if (named.length) {
				await this.notifier.send(
					`⚠️ Channel says "${action}" about ${symbol} in a reply to ${signal.symbol}, check it by hand\n\n${text}`
				);
				return [];
			}
		}
		if (signal.position) return this.openTrades({ signalId });
		if (signal.skipReason === BY_HAND) {
			await this.notifier.send(
				`✋ ${signal.symbol}: the author says "${action}". If you opened it by hand, do the same on WEEX\n\n${text}`
			);
			return [];
		}
		// Two signals on one coin can be separate plans, so the owner decides
		const held = await onCoin(signal.symbol);
		const same = held.find(item => item.side === signal.side);
		if (same && action !== 'CANCEL_ENTRY') {
			await this.notifier.send(
				`⚠️ Channel says "${action}" about a ${signal.symbol} signal that the bot skipped. It holds ${same.symbol} by another signal, check it by hand\n\n${text}`
			);
		}
		return [];
	}

	private async act(
		position: Target,
		update: ParsedUpdate,
		text: string,
		before: number | null
	) {
		if (update.action === 'CANCEL_ENTRY') {
			if (position.status === 'PENDING') {
				await this.close(position.id, 'the author cancelled the limit', true);
			} else if (position.signal.entry !== null) {
				await this.notifier.send(
					`⚠️ ${position.symbol}: the author cancelled a limit, but the bot is already in the trade, decide by hand`
				);
			}
		} else if (update.action === 'CLOSE') {
			await this.close(position.id, 'channel said close');
		} else if (update.action === 'BREAKEVEN') {
			await this.moveStopToBreakeven(position.id);
		} else if (update.action === 'MOVE_STOP' || update.action === 'MOVE_TAKE') {
			const take = update.take ? `take ${update.take}` : 'a take';
			if (update.price === null) {
				const what = update.action === 'MOVE_STOP' ? 'the stop' : take;
				await this.notifier.send(
					`⚠️ ${position.symbol}: the author moves ${what}, but the bot sees no price in the post and changes nothing, check it by hand\n\n${text}`
				);
				return;
			}
			const scale = scaleOf(position.symbol, position.signal.symbol);
			const price = scalePrice(update.price, scale);
			if (update.action === 'MOVE_STOP') {
				const from = before === null ? null : scalePrice(before, scale);
				await this.moveStop(position.id, price, from);
			} else {
				await this.notifier.send(
					`🎯 ${position.symbol}: the author puts ${take} at ${price}. The bot does not move takes, change it on WEEX if you want the same\n\n${text}`
				);
			}
		}
	}

	private async findMarket(coin: string) {
		for (const market of markets(coin)) {
			const info = await this.exchange.symbolInfo(market.symbol);
			if (info) return { ...market, info, manual: false };
		}
		return null;
	}

	private async findManualMarket(coin: string) {
		if (!this.exchange.manualInfo) return null;
		for (const market of markets(coin)) {
			const info = await this.exchange.manualInfo(market.symbol);
			if (info) return { ...market, info, manual: true };
		}
		return null;
	}

	private fee(info: SymbolInfo) {
		return Math.max(this.config.risk.feeRate, info.takerFee);
	}

	private async active(positionId: number) {
		const position = await this.prisma.position.findUnique({
			where: { id: positionId }
		});
		if (!position) throw new NotFoundException('no such position');
		if (!ACTIVE_STATUSES.includes(position.status)) {
			throw new ConflictException(
				`position is ${position.status.toLowerCase()}`
			);
		}
		if (position.dryRun !== this.config.dryRun) {
			throw new ConflictException(
				`position belongs to ${position.dryRun ? 'paper' : 'live'} mode`
			);
		}
		return position;
	}

	/** Leaves one stop for the monitor to set later, or none */
	private async planStop(positionId: number, price?: string) {
		await this.prisma.order.updateMany({
			where: { positionId, kind: 'STOP_LOSS', status: 'NEW' },
			data: { status: 'CANCELED' }
		});
		if (!price) return;
		await this.prisma.order.create({
			data: plannedOrder(positionId, 'STOP_LOSS', '0', price)
		});
	}

	/** A limit may have filled before it is cancelled, then it gets this stop */
	private async keepStop(position: Target, update: ParsedUpdate) {
		const { id, symbol, side, entryPrice, signal } = position;
		if (!entryPrice) return;
		const past = this.isPastEntry(position, update);
		if (!past && update.action !== 'BREAKEVEN') return;
		const stop = past
			? scalePrice(update.price!, scaleOf(symbol, signal.symbol))
			: Number(entryPrice);
		const { pricePrecision } = await heldInfo(this.exchange, symbol);
		await this.planStop(id, roundStop(side, stop, pricePrecision).toString());
	}

	/** `before` is the stop the same post named before the author edited it */
	async moveStop(
		positionId: number,
		price: number,
		before: number | null = null
	) {
		const position = await this.active(positionId);
		const { symbol, side } = position;
		const pending = position.status === 'PENDING';
		const info = await heldInfo(this.exchange, symbol);
		const last = await this.exchange.lastPrice(symbol);
		const entry = Number(position.entryPrice ?? last);
		const old = Number(position.stopPrice);
		const edge = pending ? entry : last;
		if (!isTighter(side, edge, price)) {
			throw new ConflictException(
				`new stop ${price} is already past the ${pending ? 'entry' : 'market'} price ${edge}, the stop stays at ${old}. If you want out, close by hand`
			);
		}
		const stop = roundStop(side, price, info.pricePrecision).toString();
		const moved = before !== null && isTighter(side, old, before);
		if (moved && !isTighter(side, stop, old)) {
			await this.notifier.send(
				`ℹ️ ${symbol}: the author edited the stop in the post to ${stop}, but it has moved to ${old} since then, the bot keeps it there`
			);
			return;
		}
		const riskUsd = Number(position.riskUsd);
		const realized = Number(position.pnlUsd ?? 0);
		const held = position.remainingQty.toString();
		const result = netPnl(side, entry, stop, held, this.fee(info))
			.plus(realized)
			.toNumber();
		if (isTighter(side, old, stop) && -result > riskUsd * RISK_TOLERANCE) {
			const { qty: fits } = positionSize({
				entry,
				stop,
				riskUsd: riskUsd + realized,
				feeRate: this.fee(info),
				qtyStep: stepFromPrecision(info.quantityPrecision),
				minQty: info.minQty
			});
			const how = pending
				? 'decide by hand'
				: `if you agree with the author, close ${new Decimal(held).minus(fits).toString()} of ${held} by hand, wait for the bot to report it and then move the stop on WEEX`;
			await this.notifier.send(
				`⚠️ ${symbol}: the author moves the stop to ${stop}, there the loss is $${(-result).toFixed(2)} with a risk of $${riskUsd}. The stop stays at ${old}, ${how}`
			);
			return;
		}
		// A stop planned earlier must not win over this one
		await this.planStop(positionId);
		if (pending) {
			await this.prisma.position.update({
				where: { id: positionId },
				data: { stopPrice: stop }
			});
			await this.notifier.send(
				`🛡 ${symbol}: stop will be ${stop} after the entry fills`
			);
			return;
		}
		try {
			if (!position.slOrderId) throw new Error('its order is not known yet');
			await this.exchange.moveStop(position.slOrderId, stop);
		} catch (error) {
			const again = isTighter(side, stop, old);
			if (again) await this.planStop(positionId, stop);
			throw new BadGatewayException(
				`the stop is still at ${old}, not at ${stop} (${reason(error)})${again ? ', the bot will try again' : ''}`
			);
		}
		await this.prisma.position.update({
			where: { id: positionId },
			data: {
				stopPrice: stop,
				// The author chose the stop, so the bot does not move it after the take
				status: realized > 0 ? 'TP1_HIT' : position.status
			}
		});
		await this.notifier.send(
			`🛡 ${symbol}: stop moved to ${stop}, the trade ends there at ${money(result)}`
		);
	}

	/** Returns what was done, for the API */
	async moveStopToBreakeven(positionId: number) {
		const position = await this.active(positionId);
		const { symbol, side } = position;
		if (position.status === 'PENDING' || !position.entryPrice) {
			throw new ConflictException('the entry is not filled yet');
		}
		const info = await heldInfo(this.exchange, symbol);
		const last = await this.exchange.lastPrice(symbol);
		const entry = position.entryPrice.toString();
		const old = Number(position.stopPrice);
		const stop = breakevenStop(
			side,
			entry,
			this.fee(info),
			last,
			info.pricePrecision
		);
		if (!isTighter(side, stop ?? entry, old)) {
			await this.notifier.send(
				`ℹ️ ${symbol}: the stop ${old} is already not worse than breakeven`
			);
			return 'already there';
		}
		if (stop) {
			await this.moveStop(positionId, stop.toNumber());
			return 'moved';
		}
		const later = roundPrice(entry, info.pricePrecision).toString();
		await this.planStop(positionId, later);
		await this.notifier.send(
			`⏳ ${symbol}: the price ${last} is past the entry, so the stop stays at ${old} and moves to ${later} when the price returns`
		);
		return 'waiting for the price to return';
	}

	async closePart(
		positionId: number,
		percent: number | null,
		take: number | null,
		ofInitial = false,
		unsure = false
	) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId },
			include: {
				orders: { where: { kind: 'TAKE_PROFIT' }, orderBy: { id: 'asc' } }
			}
		});
		const { symbol, side } = position;
		const since = position.createdAt.getTime() - 60_000;
		let live = await this.exchange.position(symbol, side);
		if (!live) {
			// One empty answer does not mean that the position is closed
			await pause(1500);
			live = await this.exchange.position(symbol, side);
		}
		if (!live) {
			await this.notifier.send(
				`ℹ️ ${symbol}: author fixed a part, but WEEX shows no position now`
			);
			return;
		}
		const info = await this.exchange.symbolInfo(symbol);
		if (!info) {
			// The takes work without the API, a cancelled one could not be placed again
			throw new Error('WEEX takes no API orders on it now, close it by hand');
		}
		const saved = position.remainingQty.toString();
		let remaining = Decimal.min(saved, live.size);
		const waiting = await this.exchange.waitingOrders();
		const onWeex = (id: string | null) => waiting.some(item => item.id === id);
		const missing = position.orders.some(
			({ status, exchangeOrderId: id }) =>
				['NEW', CANCELING].includes(status) && id !== null && !onWeex(id)
		);
		let fills = missing ? await this.exchange.fills(symbol, since) : [];
		const unclear = position.orders.some(
			({ status, exchangeOrderId: id }) =>
				status === 'NEW' &&
				id !== null &&
				!onWeex(id) &&
				!fills.some(fill => fill.orderId === id)
		);
		if (unclear && !remaining.lt(saved)) {
			// The fill of a take can show a moment later than the take disappears
			await pause(3000);
			fills = await this.exchange.fills(symbol, since);
			live = (await this.exchange.position(symbol, side)) ?? live;
			remaining = Decimal.min(saved, live.size);
		}
		const takes = numberTakes(
			position.orders.map(({ clientOrderId, status, ...order }) => {
				const exchangeOrderId =
					order.exchangeOrderId ??
					waiting.find(item => item.clientId === clientOrderId)?.id ??
					null;
				const here = exchangeOrderId === null || onWeex(exchangeOrderId);
				const sold = fills.some(fill => fill.orderId === exchangeOrderId);
				// The user may have removed a take on WEEX, then it did not fill
				const removed =
					status === 'NEW' && !here && !sold && !remaining.lt(saved);
				const canceled = status === 'CANCELED' || removed;
				return {
					id: order.id,
					exchangeOrderId,
					price: order.price?.toString() ?? null,
					qty: order.qty.toString(),
					canceled,
					done: !canceled && !here && (status !== CANCELING || sold)
				};
			})
		);
		const open = takes.find(item => !item.done && !item.canceled);
		const named = takes.filter(item => item.index === (take ?? 0) - 1);
		const target =
			named.find(item => !item.done && !item.canceled) ??
			named.find(item => item.done) ??
			named[0] ??
			open;
		if (take !== null && percent === null && (!target || target.done)) {
			await this.notifier.send(
				`ℹ️ ${symbol}: author fixed take ${take}, it is already done`
			);
			return;
		}
		// "Fixed a part" must not close everything when one take is left
		const whole =
			target &&
			!target.canceled &&
			((take && !unsure) || remaining.minus(target.qty).gte(info.minQty))
				? new Decimal(target.qty)
				: remaining.mul(PART);
		const wanted = percent
			? percentQty(position.qty.toString(), remaining, percent, ofInitial)
			: whole;
		let qty = Decimal.min(
			roundDown(wanted, stepFromPrecision(info.quantityPrecision)),
			remaining
		);
		if (qty.lt(info.minQty)) {
			await this.notifier.send(
				`ℹ️ ${symbol}: author fixed a part, but ${qty.toString()} is below the minimum ${info.minQty}, nothing closed`
			);
			return;
		}

		const cuts: ReturnType<typeof cutTakes> = [];
		let size = new Decimal(live.size);
		for (const cut of cutTakes(
			takes,
			target?.id ?? null,
			remaining.minus(qty),
			info.minQty
		)) {
			const mark = (status: string) =>
				this.prisma.order.update({ where: { id: cut.id }, data: { status } });
			// When the close stops half way, the monitor puts this take back
			await mark(CANCELING);
			const { exchangeOrderId: id } = cut;
			const state = id ? await this.cancelTake(id) : 'cancelled';
			if (state === 'waiting') {
				await mark('NEW');
				await this.notifier.send(
					`⚠️ ${symbol}: take ${cut.index + 1} could not be cancelled, it stays as it was`
				);
				continue;
			}
			if (state === 'gone') {
				// WEEX may show the fill or the new size a moment later
				const look = async () => {
					const sold = (await this.exchange.fills(symbol, since))
						.filter(fill => fill.orderId === id)
						.reduce((sum, fill) => sum.plus(fill.qty), new Decimal(0));
					const now = await this.exchange.position(symbol, side);
					return Decimal.max(sold, size.minus(now?.size ?? 0));
				};
				let filled = await look();
				if (filled.lte(0)) {
					await pause(3000);
					filled = await look();
				}
				if (filled.gt(0)) {
					await mark('NEW');
					size = size.minus(filled);
					qty = qty.minus(filled);
					continue;
				}
			}
			cuts.push(cut);
		}
		if (qty.lt(info.minQty)) {
			await this.notifier.send(
				`ℹ️ ${symbol}: author fixed a part, the take has just filled for it, nothing more to close`
			);
			return;
		}

		const order = plannedOrder(positionId, 'CLOSE', qty.toString());
		const rest = cuts.filter(cut => cut.left.gt(0));
		await this.prisma.$transaction([
			this.prisma.order.create({ data: order }),
			// The cancelled row keeps only the closed part
			...cuts.map(cut =>
				this.prisma.order.update({
					where: { id: cut.id },
					data: {
						status: 'CANCELED',
						qty: new Decimal(cut.qty).minus(cut.left).toString()
					}
				})
			),
			...rest.map(cut =>
				this.prisma.order.create({
					data: plannedOrder(
						positionId,
						'TAKE_PROFIT',
						cut.left.toString(),
						String(cut.price)
					)
				})
			)
		]);
		const { clientOrderId } = order;
		let note = '';
		try {
			const exchangeOrderId = await this.exchange.closePosition(
				symbol,
				side,
				formatQty(qty, info.quantityPrecision),
				clientOrderId
			);
			await this.prisma.order.update({
				where: { clientOrderId },
				data: { exchangeOrderId }
			});
		} catch (error) {
			if (isRefused(error)) {
				await this.prisma.$transaction([
					this.prisma.order.update({
						where: { clientOrderId },
						data: { status: 'REJECTED' }
					}),
					this.prisma.order.updateMany({
						where: { id: { in: cuts.map(cut => cut.id) } },
						data: { status: CANCELING }
					})
				]);
				throw error;
			}
			note = `, no clear answer (${reason(error)}), the bot will check it and try again`;
		}
		const what = percent
			? `${percent}%${ofInitial ? ' of the initial size' : ''}`
			: take
				? `take ${take}`
				: 'a part';
		const left = rest.map(
			cut =>
				`, take ${cut.index + 1} is now ${cut.left.toString()} at ${Number(cut.price)}`
		);
		await this.notifier.send(
			`✂️ ${symbol}: author fixed ${what}, closing ${qty.toString()} of ${remaining.toString()} by market${left.join('')}${note}`
		);
	}

	/** After an error the take may be cancelled, filled or still waiting */
	private async cancelTake(id: string) {
		for (let attempt = 0; attempt < 2; attempt++) {
			const cancelled = await this.exchange.cancelAlgo(id).then(
				() => true,
				() => false
			);
			if (cancelled) return 'cancelled';
			await pause(1000);
			const waiting = await this.exchange.waitingOrders();
			if (!waiting.some(item => item.id === id)) return 'gone';
		}
		return 'waiting';
	}

	/**
	 * The row is saved first, so the monitor finishes what WEEX did not.
	 * Returns what was done, for the API.
	 */
	async close(positionId: number, why: string, keepFilled = false) {
		const position = await this.active(positionId);
		const { symbol, side } = position;
		const remaining = position.remainingQty.toString();
		const pending = position.status === 'PENDING';
		const planned = await this.prisma.order.findFirst({
			where: {
				positionId,
				kind: 'CLOSE',
				status: 'NEW',
				exchangeOrderId: null
			},
			orderBy: { id: 'desc' }
		});
		const covers =
			planned && new Decimal(planned.qty.toString()).gte(remaining);
		if (planned && (keepFilled || covers)) {
			await this.notifier.send(`ℹ️ ${symbol}: ${why}, already in progress`);
			return 'already closing';
		}
		const order = await this.prisma.order.create({
			data: plannedOrder(positionId, 'CLOSE', keepFilled ? '0' : remaining)
		});
		if (pending) {
			await this.notifier.send(`🚫 ${symbol}: ${why}, cancelling the entry`);
			return 'cancelling the entry';
		}
		try {
			const live = await this.exchange.position(symbol, side);
			if (!live) {
				await this.notifier.send(
					`ℹ️ ${symbol}: ${why}, but WEEX shows no position now. If it is still there, the bot closes it on the next check`
				);
				return 'no position on WEEX';
			}
			const exchangeOrderId = await this.exchange.closePosition(
				symbol,
				side,
				Decimal.min(remaining, live.size).toString(),
				order.clientOrderId
			);
			await this.prisma.order.update({
				where: { id: order.id },
				data: { exchangeOrderId }
			});
		} catch (error) {
			throw new BadGatewayException(
				`not closed yet (${reason(error)}), the bot will try again`
			);
		}
		await this.notifier.send(`🔴 ${symbol}: closing by market, ${why}`);
		return 'closing';
	}
}
