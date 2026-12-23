import { openMessage } from './messages';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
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
	type SymbolInfo
} from '../exchange/exchange.types';
import { Prisma } from '../generated/prisma/client';
import type { Side } from '../parser/signal.types';
import { validateSignal } from '../parser/signal.validator';
import { PrismaService } from '../prisma/prisma.service';
import {
	breakevenPrice,
	formatQty,
	chooseLeverage,
	cutTakes,
	netPnl,
	roundStop,
	riskAmount,
	percentQty,
	roundDown,
	takesLeft,
	positionSize,
	roundPrice,
	stepFromPrecision,
	type Take
} from '../risk/risk';
import { SettingsService } from '../signals/settings.service';
import { NotifierService } from '../telegram/notifier.service';
import { markets, scaleOf, scalePrice, scaleSignal } from './symbols';
import { ACTIVE_STATUSES, clientId } from './trading.constants';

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

	private async skip(signalId: number, symbol: string, reason: string) {
		await this.prisma.signal.update({
			where: { id: signalId },
			data: { status: 'SKIPPED', skipReason: reason }
		});
		await this.notifier.send(`⏭ ${symbol}: skipped, ${reason}`);
	}

	async lossToday() {
		const start = new Date();
		start.setHours(0, 0, 0, 0);
		const result = await this.prisma.position.aggregate({
			where: {
				status: 'CLOSED',
				closedAt: { gte: start },
				dryRun: this.config.dryRun
			},
			_sum: { pnlUsd: true }
		});
		const pnl = Number(result._sum.pnlUsd ?? 0);
		return pnl < 0 ? -pnl : 0;
	}

	@OnEvent(SIGNAL_PARSED, { async: true, promisify: true })
	async onSignal(event: SignalParsedEvent) {
		try {
			await this.open(event);
		} catch (error) {
			const message = (error as Error).message;
			this.logger.error(`Signal #${event.signalId}: ${message}`);
			await this.prisma.signal.update({
				where: { id: event.signalId },
				data: { status: 'FAILED', skipReason: message.slice(0, 500) }
			});
			await this.notifier.send(`❌ ${event.signal.symbol}: ${message}`);
		}
	}

	private async open({
		signalId,
		topic,
		postedAt,
		signal: raw
	}: SignalParsedEvent) {
		const risk = this.config.risk;
		let symbol = `${raw.symbol}USDT`;

		if (await this.settings.isPaused())
			return this.skip(signalId, symbol, 'bot is paused');

		const ageMin = (Date.now() - postedAt.getTime()) / 60000;
		if (ageMin > risk.maxSignalAgeMin) {
			return this.skip(
				signalId,
				symbol,
				`signal is ${ageMin.toFixed(1)} min old`
			);
		}

		const market =
			(await this.findMarket(raw.symbol)) ??
			(await this.findManualMarket(raw.symbol));
		if (!market) {
			const why = await this.exchange.whyNotTradable?.(`${raw.symbol}USDT`);
			return this.skip(signalId, symbol, why ?? 'not traded on WEEX');
		}
		const { info, manual } = market;
		symbol = market.symbol;
		const signal = scaleSignal(raw, market.scale);

		const price = await this.exchange.lastPrice(symbol);
		const invalid = validateSignal(signal, price, risk.maxStopDistancePct);
		if (invalid) return this.skip(signalId, symbol, invalid);

		const active = await this.prisma.position.findMany({
			where: { status: { in: ACTIVE_STATUSES }, dryRun: this.config.dryRun }
		});
		if (!manual && active.some(position => position.symbol === symbol)) {
			return this.skip(
				signalId,
				symbol,
				'position on this symbol is already open'
			);
		}
		if (!manual && active.length >= risk.maxOpenPositions) {
			return this.skip(
				signalId,
				symbol,
				`already ${active.length} open positions`
			);
		}
		const loss = await this.lossToday();
		if (loss >= risk.dailyLossLimitUsd) {
			return this.skip(
				signalId,
				symbol,
				`daily loss limit reached ($${loss.toFixed(2)})`
			);
		}

		const useMarket =
			signal.entry === null ||
			(Math.abs(price - signal.entry) / signal.entry) * 100 <=
				risk.entryTolerancePct;
		const entry = useMarket ? price : signal.entry!;
		const fee = Math.max(risk.feeRate, info.takerFee);
		const available = await this.exchange.availableUsdt();
		const riskUsd = riskAmount({
			pct: risk.riskPerTradePct,
			usd: risk.riskPerTradeUsd,
			balance: available,
			topicUsd: topic === null ? undefined : risk.riskByTopic.get(topic)
		});
		if (riskUsd <= 0) {
			return this.skip(signalId, symbol, 'no balance to risk');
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
			return this.skip(
				signalId,
				symbol,
				`risk $${riskUsd} is below min size ${info.minQty}`
			);
		}

		const leverage = chooseLeverage({
			entry,
			stop: signal.stop,
			qty: size.qty,
			availableUsd: available,
			maxMarginShare: risk.maxMarginShare,
			maxLeverage: Math.min(risk.maxLeverage, info.maxLeverage),
			freeSlots: Math.max(1, risk.maxOpenPositions - active.length)
		});
		if (!leverage.ok) return this.skip(signalId, symbol, leverage.reason);

		const qty = formatQty(size.qty, info.quantityPrecision);
		if (manual) {
			await this.prisma.signal.update({
				where: { id: signalId },
				data: {
					status: 'SKIPPED',
					skipReason: 'not tradable via API, sent to open by hand'
				}
			});
			await this.notifier.sendHtml(
				openMessage({
					manual: true,
					side: signal.side,
					symbol,
					leverage: leverage.leverage,
					market: useMarket,
					entry,
					stop: signal.stop,
					qty,
					margin: leverage.margin.toNumber(),
					riskUsd,
					targets: signal.targets
				})
			);
			return;
		}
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

		let orderId: string | null = null;
		try {
			await this.exchange.setLeverage(symbol, leverage.leverage);
			const entryClientId = clientId(position.id, 'e');
			orderId = await this.exchange.placeEntry({
				symbol,
				side: signal.side,
				qty,
				type: useMarket ? 'MARKET' : 'LIMIT',
				price: useMarket
					? undefined
					: roundPrice(entry, info.pricePrecision).toString(),
				stopPrice: roundPrice(signal.stop, info.pricePrecision).toString(),
				clientOrderId: entryClientId
			});
			await this.prisma.order.create({
				data: {
					positionId: position.id,
					kind: 'ENTRY',
					exchangeOrderId: orderId,
					clientOrderId: entryClientId,
					price: useMarket ? null : entry,
					qty,
					status: 'NEW'
				}
			});
			await this.prisma.position.update({
				where: { id: position.id },
				data: { entryOrderId: orderId }
			});
		} catch (error) {
			await this.prisma.position.update({
				where: { id: position.id },
				data: { status: 'FAILED' }
			});
			const placed = orderId;
			const cancelled = placed
				? await this.exchange
						.cancelOrder(symbol, placed)
						.then(() => true)
						.catch(() => false)
				: false;
			const live = await this.exchange
				.position(symbol, signal.side)
				.catch(() => null);
			if (live && live.size > 0) {
				await this.notifier.send(
					`🚨 ${symbol}: the entry call failed but WEEX shows an open ${signal.side} of ${live.size}. The bot does not manage it, set a stop by hand`
				);
			} else if (!cancelled) {
				await this.notifier.send(
					`🚨 ${symbol}: the entry call failed (${(error as Error).message}). Check WEEX for a resting entry order and cancel it by hand`
				);
			}
			throw error;
		}

		await this.prisma.signal.update({
			where: { id: signalId },
			data: { status: 'OPENED' }
		});
		await this.notifier.sendHtml(
			openMessage({
				side: signal.side,
				symbol,
				leverage: leverage.leverage,
				market: useMarket,
				entry,
				stop: signal.stop,
				qty,
				riskUsd,
				margin: leverage.margin.toNumber(),
				targets: signal.targets
			})
		);
	}

	@OnEvent(UPDATE_PARSED, { async: true, promisify: true })
	async onUpdate(event: UpdateParsedEvent) {
		try {
			await this.applyUpdate(event);
		} catch (error) {
			const text = (error as Error).message;
			this.logger.error(`Update ${event.update.action}: ${text}`);
			await this.notifier.send(`❌ ${event.update.action} failed: ${text}`);
		}
	}

	private async applyUpdate({
		channelId,
		topic,
		signalId,
		update
	}: UpdateParsedEvent) {
		let positions;
		if (signalId !== null) {
			positions = await this.prisma.position.findMany({
				where: {
					signalId,
					status: { in: ACTIVE_STATUSES },
					dryRun: this.config.dryRun
				},
				include: { signal: { select: { symbol: true } } }
			});
		} else if (update.symbol || update.all) {
			positions = await this.prisma.position.findMany({
				where: {
					status: { in: ACTIVE_STATUSES },
					dryRun: this.config.dryRun,
					signal: { channelId, topic },
					...(update.symbol
						? {
								symbol: {
									in: markets(update.symbol).map(market => market.symbol)
								}
							}
						: {})
				},
				orderBy: { createdAt: 'desc' },
				include: { signal: { select: { symbol: true } } }
			});
		} else {
			const open = await this.prisma.position.count({
				where: {
					status: { in: ACTIVE_STATUSES },
					dryRun: this.config.dryRun,
					signal: { channelId, topic }
				}
			});
			if (open) {
				await this.notifier.send(
					`⚠️ Channel says "${update.action}" without replying to a signal, check it by hand`
				);
			}
			return;
		}
		if (!positions.length) return;
		if (positions.length > 1 && !update.all) {
			await this.notifier.send(
				`⚠️ Channel update "${update.action}" matches ${positions.length} positions, do it by hand`
			);
			return;
		}
		for (const position of positions) {
			try {
				if (update.partial && update.action !== 'CLOSE') {
					await this.closePart(
						position.id,
						update.percent,
						update.take,
						update.ofInitial
					);
				}
				if (update.action === 'CANCEL_ENTRY') {
					if (position.status === 'PENDING') {
						await this.close(position.id, 'author cancelled the limit', true);
					}
				} else if (update.action === 'CLOSE') {
					await this.close(position.id, 'channel said close');
				} else if (update.action === 'BREAKEVEN') {
					await this.moveStopToBreakeven(position.id);
				} else if (update.price !== null) {
					await this.moveStop(
						position.id,
						scalePrice(
							update.price,
							scaleOf(position.symbol, position.signal.symbol)
						)
					);
				}
			} catch (error) {
				await this.notifier.send(
					`❌ ${position.symbol} ${update.action}: ${(error as Error).message}`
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

	async moveStop(positionId: number, price: number) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		if (!ACTIVE_STATUSES.includes(position.status)) {
			throw new Error(`position is ${position.status.toLowerCase()}`);
		}
		if (position.status === 'PENDING') {
			await this.prisma.position.update({
				where: { id: positionId },
				data: { stopPrice: price }
			});
			await this.notifier.send(
				`🛡 ${position.symbol}: stop will be ${price} after the entry fills`
			);
			return;
		}
		if (!position.slOrderId) throw new Error('stop order is not known yet');
		const info = await this.exchange.symbolInfo(position.symbol);
		const last = await this.exchange.lastPrice(position.symbol);
		const valid = position.side === 'LONG' ? price < last : price > last;
		if (!valid)
			throw new Error(`new stop ${price} is past the market price ${last}`);
		const trigger = roundStop(
			position.side,
			price,
			info?.pricePrecision ?? 8
		).toString();
		await this.exchange.moveStop(position.slOrderId, trigger);
		await this.prisma.position.update({
			where: { id: positionId },
			data: { stopPrice: trigger }
		});
		await this.notifier.send(`🛡 ${position.symbol}: stop moved to ${trigger}`);
	}

	async moveStopToBreakeven(positionId: number) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		if (position.status === 'PENDING') {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: breakeven asked before the entry filled, the stop stays at the signal stop`
			);
			return;
		}
		if (!position.entryPrice) throw new Error('entry price is not known yet');
		const info = await this.exchange.symbolInfo(position.symbol);
		const price = breakevenPrice(
			position.side,
			position.entryPrice.toString(),
			Math.max(this.config.risk.feeRate, info?.takerFee ?? 0)
		);
		await this.moveStop(positionId, price.toNumber());
	}

	async closePart(
		positionId: number,
		percent: number | null,
		take: number | null,
		ofInitial = false
	) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId },
			include: {
				orders: { where: { kind: 'TAKE_PROFIT' }, orderBy: { id: 'asc' } }
			}
		});
		if (position.status === 'PENDING') {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: author fixed a part, entry is not filled yet`
			);
			return;
		}
		const info = await this.exchange.symbolInfo(position.symbol);
		if (!info) throw new Error('symbol info is missing');
		const remaining = new Decimal(position.remainingQty.toString());
		const filled = new Decimal(position.qty.toString()).minus(remaining);
		const takes = takesLeft(
			position.orders.map(order => ({
				id: order.id,
				exchangeOrderId: order.exchangeOrderId,
				price: order.price?.toString() ?? null,
				qty: order.qty.toString(),
				canceled: order.status === 'CANCELED'
			})),
			filled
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
				`ℹ️ ${position.symbol}: author fixed take ${take}, it is already done`
			);
			return;
		}
		const wanted = percent
			? percentQty(position.qty.toString(), remaining, percent, ofInitial)
			: target && !target.canceled
				? new Decimal(target.qty)
				: remaining.mul(0.4);
		let qty = roundDown(wanted, stepFromPrecision(info.quantityPrecision));
		if (qty.lt(info.minQty)) {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: author fixed a part, but ${qty.toString()} is below the minimum ${info.minQty}, nothing closed`
			);
			return;
		}
		const live = await this.exchange.position(position.symbol, position.side);
		if (!live || live.size <= 0) {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: author fixed a part, but the position is already closed on WEEX`
			);
			return;
		}
		const size = new Decimal(live.size);
		if (qty.gte(remaining)) qty = remaining;
		if (qty.gt(size)) qty = size;

		const cuts: ReturnType<typeof cutTakes> = [];
		for (const cut of cutTakes(
			takes,
			target?.id ?? null,
			remaining.minus(qty),
			info.minQty
		)) {
			if (cut.exchangeOrderId) {
				try {
					await this.exchange.cancelAlgo(cut.exchangeOrderId);
				} catch (error) {
					const reason = `take ${cut.index + 1} could not be cancelled (${(error as Error).message})`;
					if (cuts.length === 0) {
						await this.notifier.send(
							`ℹ️ ${position.symbol}: ${reason}, most likely it already filled, nothing closed`
						);
						return;
					}
					await this.notifier.send(
						`⚠️ ${position.symbol}: ${reason}, it stays as it was`
					);
					continue;
				}
			}
			await this.prisma.order.update({
				where: { id: cut.id },
				data: { status: 'CANCELED' }
			});
			cuts.push(cut);
		}
		const fixClientId = clientId(position.id, 'f');
		let orderId: string;
		try {
			orderId = await this.exchange.closePosition(
				position.symbol,
				position.side,
				formatQty(qty, info.quantityPrecision),
				fixClientId
			);
		} catch (error) {
			for (const cut of cuts) {
				await this.placeTakeAgain(position, cut, new Decimal(cut.qty), info);
			}
			throw error;
		}
		await this.prisma.order.create({
			data: {
				positionId,
				kind: 'CLOSE',
				exchangeOrderId: orderId,
				clientOrderId: fixClientId,
				qty: qty.toString(),
				status: 'NEW'
			}
		});
		await this.notifier.send(
			`✂️ ${position.symbol}: author fixed ${percent ? `${percent}%${ofInitial ? ' of the initial size' : ''}` : take ? `take ${take}` : 'a part'}, closing ${qty.toString()} of ${remaining.toString()} by market`
		);
		for (const cut of cuts) {
			if (cut.left.gt(0)) {
				await this.placeTakeAgain(position, cut, cut.left, info);
			}
		}
	}

	private async placeTakeAgain(
		position: { id: number; symbol: string; side: Side },
		take: Take,
		qty: Decimal,
		info: SymbolInfo
	) {
		const price = new Decimal(take.price ?? 0);
		const takeClientId = clientId(position.id, `t${take.index + 1}`);
		let orderId: string;
		try {
			orderId = await this.exchange.placeTakeProfit({
				symbol: position.symbol,
				side: position.side,
				triggerPrice: roundPrice(price, info.pricePrecision).toString(),
				qty: formatQty(qty, info.quantityPrecision),
				clientOrderId: takeClientId
			});
		} catch (error) {
			await this.notifier.send(
				`🚨 ${position.symbol}: ${qty.toString()} left without a take at ${price.toString()} (${(error as Error).message}), place it on WEEX by hand`
			);
			return;
		}
		// The cancelled row keeps only the closed part, takesLeft counts by it
		await this.prisma.order.update({
			where: { id: take.id },
			data: { qty: new Decimal(take.qty).minus(qty).toString() }
		});
		await this.prisma.order.create({
			data: {
				positionId: position.id,
				kind: 'TAKE_PROFIT',
				exchangeOrderId: orderId,
				clientOrderId: takeClientId,
				price: price.toString(),
				qty: qty.toString(),
				status: 'NEW'
			}
		});
		await this.notifier.send(
			`🎯 ${position.symbol}: take ${take.index + 1} is now ${qty.toString()} at ${price.toString()}`
		);
	}

	private async closeFilledEntry(
		position: {
			id: number;
			symbol: string;
			side: Side;
			riskUsd: Prisma.Decimal;
		},
		state: { executedQty: number; avgPrice: number },
		reason: string
	) {
		const live = await this.exchange.position(position.symbol, position.side);
		if (!live || live.size <= 0) {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: entry had filled and the position is already gone, the monitor will record it`
			);
			return;
		}
		const qty = String(Math.min(state.executedQty, live.size));
		await this.exchange.closePosition(
			position.symbol,
			position.side,
			qty,
			clientId(position.id, 'c')
		);
		await this.exchange
			.cancelProtectOrders(position.symbol, position.side)
			.catch(error =>
				this.notifier.send(
					`⚠️ ${position.symbol}: some stop/take orders were not cancelled (${(error as Error).message}), remove them on WEEX`
				)
			);
		const exit = await this.exchange.lastPrice(position.symbol);
		const entry = state.avgPrice || exit;
		const info = await this.exchange.symbolInfo(position.symbol);
		const total = netPnl(
			position.side,
			entry,
			exit,
			qty,
			Math.max(this.config.risk.feeRate, info?.takerFee ?? 0)
		);
		await this.prisma.position.update({
			where: { id: position.id },
			data: {
				status: 'CLOSED',
				entryPrice: entry,
				qty,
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
			`🔴 ${position.symbol}: entry had already filled, closed by market, ${reason}`
		);
	}

	async close(positionId: number, reason: string, keepFilled = false) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		if (!ACTIVE_STATUSES.includes(position.status)) {
			throw new Error(`position is ${position.status.toLowerCase()}`);
		}
		if (position.dryRun !== this.config.dryRun) {
			throw new Error(
				`position belongs to ${position.dryRun ? 'paper' : 'live'} mode`
			);
		}
		if (position.status === 'PENDING') {
			if (position.entryOrderId) {
				const cancelError = await this.exchange
					.cancelOrder(position.symbol, position.entryOrderId)
					.then(
						() => null,
						(error: Error) => error
					);
				const state = await this.exchange.order(
					position.symbol,
					position.entryOrderId
				);
				if (cancelError && state.status === 'NEW' && !state.executedQty) {
					throw cancelError;
				}
				if (state.executedQty > 0 && keepFilled) {
					await this.notifier.send(
						`⚠️ ${position.symbol}: entry was already filled for ${state.executedQty}, keeping that part with its stop`
					);
					return;
				}
				if (state.executedQty > 0) {
					return this.closeFilledEntry(position, state, reason);
				}
			}
			await this.prisma.position.update({
				where: { id: positionId },
				data: { status: 'CANCELLED', remainingQty: 0, closedAt: new Date() }
			});
			await this.notifier.send(
				`🚫 ${position.symbol}: entry cancelled, ${reason}`
			);
			return;
		}
		let remaining = new Decimal(position.remainingQty.toString());
		if (remaining.lte(0)) return;
		const live = await this.exchange.position(position.symbol, position.side);
		if (!live || live.size <= 0) {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: already closed on WEEX, the monitor will record it`
			);
			return;
		}
		if (remaining.gt(live.size)) remaining = new Decimal(live.size);
		const closeClientId = clientId(position.id, 'c');
		const orderId = await this.exchange.closePosition(
			position.symbol,
			position.side,
			remaining.toString(),
			closeClientId
		);
		await this.prisma.order.create({
			data: {
				positionId,
				kind: 'CLOSE',
				exchangeOrderId: orderId,
				clientOrderId: closeClientId,
				qty: remaining.toString(),
				status: 'NEW'
			}
		});
		await this.notifier.send(
			`🔴 ${position.symbol}: closing by market, ${reason}`
		);
	}
}
