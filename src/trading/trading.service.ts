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
import { EXCHANGE, type ExchangeClient } from '../exchange/exchange.types';
import { validateSignal } from '../parser/signal.validator';
import { PrismaService } from '../prisma/prisma.service';
import {
	breakevenPrice,
	formatQty,
	chooseLeverage,
	riskAmount,
	roundDown,
	takesLeft,
	positionSize,
	roundPrice,
	stepFromPrecision
} from '../risk/risk';
import { SettingsService } from '../signals/settings.service';
import { NotifierService } from '../telegram/notifier.service';
import { ACTIVE_STATUSES, clientId } from './trading.constants';

const ACTION_NAMES: Record<string, string> = {
	CLOSE: 'закрыть',
	BREAKEVEN: 'стоп в бу',
	MOVE_STOP: 'перенос стопа',
	PARTIAL: 'частичная фиксация',
	CANCEL_ENTRY: 'отмена лимитки'
};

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
		await this.notifier.send(`⏭ ${symbol}: пропуск, ${reason}`);
	}

	async lossToday() {
		const start = new Date();
		start.setHours(0, 0, 0, 0);
		const result = await this.prisma.position.aggregate({
			where: { status: 'CLOSED', closedAt: { gte: start } },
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

	private async open({ signalId, postedAt, signal }: SignalParsedEvent) {
		const risk = this.config.risk;
		const symbol = `${signal.symbol}USDT`;

		if (await this.settings.isPaused())
			return this.skip(signalId, symbol, 'бот на паузе');

		const ageMin = (Date.now() - postedAt.getTime()) / 60000;
		if (ageMin > risk.maxSignalAgeMin) {
			return this.skip(
				signalId,
				symbol,
				`сигнал устарел, ${ageMin.toFixed(1)} мин`
			);
		}

		const info = await this.exchange.symbolInfo(symbol);
		if (!info) return this.skip(signalId, symbol, 'монеты нет на WEEX');

		const price = await this.exchange.lastPrice(symbol);
		const invalid = validateSignal(signal, price, risk.maxStopDistancePct);
		if (invalid) return this.skip(signalId, symbol, invalid);

		const active = await this.prisma.position.findMany({
			where: { status: { in: ACTIVE_STATUSES } }
		});
		if (active.some(position => position.symbol === symbol)) {
			return this.skip(signalId, symbol, 'по этой монете уже есть позиция');
		}
		if (active.length >= risk.maxOpenPositions) {
			return this.skip(
				signalId,
				symbol,
				`уже открыто позиций: ${active.length}`
			);
		}
		const loss = await this.lossToday();
		if (loss >= risk.dailyLossLimitUsd) {
			return this.skip(
				signalId,
				symbol,
				`дневной лимит убытка исчерпан ($${loss.toFixed(2)})`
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
			balance: available
		});
		if (riskUsd <= 0) {
			return this.skip(signalId, symbol, 'нет баланса для риска');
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
				`риск $${riskUsd} меньше минимального объёма ${info.minQty}`
			);
		}

		const leverage = chooseLeverage({
			entry,
			stop: signal.stop,
			qty: size.qty,
			availableUsd: available,
			maxMarginShare: risk.maxMarginShare,
			maxLeverage: Math.min(risk.maxLeverage, info.maxLeverage)
		});
		if (!leverage.ok) return this.skip(signalId, symbol, leverage.reason);

		const qty = formatQty(size.qty, info.quantityPrecision);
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

		try {
			await this.exchange.setLeverage(symbol, leverage.leverage);
			const entryClientId = clientId(position.id, 'e');
			const orderId = await this.exchange.placeEntry({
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
			throw error;
		}

		await this.prisma.signal.update({
			where: { id: signalId },
			data: { status: 'OPENED' }
		});
		await this.notifier.send(
			[
				`🟢 ${signal.side} ${symbol} x${leverage.leverage}`,
				`${useMarket ? 'по рынку' : `лимит ${entry}`}, объём ${qty}, стоп ${signal.stop}`,
				`риск $${riskUsd}, маржа $${leverage.margin.toFixed(2)}`,
				`тейки ${signal.targets.join(' / ')}`
			].join('\n')
		);
	}

	@OnEvent(UPDATE_PARSED, { async: true, promisify: true })
	async onUpdate({ channelId, signalId, update }: UpdateParsedEvent) {
		let positions;
		if (signalId !== null) {
			positions = await this.prisma.position.findMany({
				where: { signalId, status: { in: ACTIVE_STATUSES } }
			});
		} else if (update.symbol || update.all) {
			positions = await this.prisma.position.findMany({
				where: {
					status: { in: ACTIVE_STATUSES },
					signal: { channelId },
					...(update.symbol ? { symbol: `${update.symbol}USDT` } : {})
				},
				orderBy: { createdAt: 'desc' }
			});
		} else {
			const open = await this.prisma.position.count({
				where: { status: { in: ACTIVE_STATUSES }, signal: { channelId } }
			});
			if (open) {
				await this.notifier.send(
					`⚠️ В канале «${ACTION_NAMES[update.action]}» без ответа на сигнал, проверь руками`
				);
			}
			return;
		}
		if (!positions.length) return;
		if (positions.length > 1 && !update.all) {
			await this.notifier.send(
				`⚠️ Команда «${ACTION_NAMES[update.action]}» подходит к ${positions.length} позициям, сделай руками`
			);
			return;
		}
		for (const position of positions) {
			try {
				if (update.partial && update.action !== 'CLOSE') {
					await this.closePart(position.id, update.percent, update.take);
				}
				if (update.action === 'CANCEL_ENTRY') {
					if (position.status === 'PENDING') {
						await this.close(position.id, 'автор отменил лимитку');
					}
				} else if (update.action === 'CLOSE') {
					await this.close(position.id, 'автор закрыл сделку');
				} else if (update.action === 'BREAKEVEN') {
					await this.moveStopToBreakeven(position.id);
				} else if (update.price !== null) {
					await this.moveStop(position.id, update.price);
				}
			} catch (error) {
				await this.notifier.send(
					`❌ ${position.symbol}, ${ACTION_NAMES[update.action]}: ${(error as Error).message}`
				);
			}
		}
	}

	async moveStop(positionId: number, price: number) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		if (position.status === 'PENDING') {
			await this.prisma.position.update({
				where: { id: positionId },
				data: { stopPrice: price }
			});
			await this.notifier.send(
				`🛡 ${position.symbol}: стоп будет ${price}, когда исполнится вход`
			);
			return;
		}
		if (!position.slOrderId) throw new Error('стоп-ордер ещё не известен');
		const info = await this.exchange.symbolInfo(position.symbol);
		const last = await this.exchange.lastPrice(position.symbol);
		const valid = position.side === 'LONG' ? price < last : price > last;
		if (!valid)
			throw new Error(`новый стоп ${price} уже за рыночной ценой ${last}`);
		const trigger = roundPrice(price, info?.pricePrecision ?? 8).toString();
		await this.exchange.moveStop(position.slOrderId, trigger);
		await this.prisma.position.update({
			where: { id: positionId },
			data: { stopPrice: trigger }
		});
		await this.notifier.send(
			`🛡 ${position.symbol}: стоп перенесён на ${trigger}`
		);
	}

	async moveStopToBreakeven(positionId: number) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		if (!position.entryPrice) throw new Error('цена входа ещё не известна');
		const price = breakevenPrice(
			position.side,
			position.entryPrice.toString(),
			this.config.risk.feeRate
		);
		await this.moveStop(positionId, price.toNumber());
	}

	async closePart(
		positionId: number,
		percent: number | null,
		take: number | null
	) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId },
			include: {
				orders: { where: { kind: 'TAKE_PROFIT' }, orderBy: { id: 'asc' } }
			}
		});
		if (position.status === 'PENDING') {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: автор зафиксировал часть, но вход ещё не исполнен`
			);
			return;
		}
		const info = await this.exchange.symbolInfo(position.symbol);
		if (!info) throw new Error('нет данных по монете');
		const remaining = new Decimal(position.remainingQty.toString());
		const filled = new Decimal(position.qty.toString()).minus(remaining);
		const takes = takesLeft(
			position.orders.map(order => ({
				id: order.id,
				exchangeOrderId: order.exchangeOrderId,
				qty: order.qty.toString(),
				canceled: order.status === 'CANCELED'
			})),
			filled
		);
		const target =
			take !== null
				? takes.find(item => item.index === take - 1)
				: takes.find(item => !item.done && !item.canceled);
		if (take !== null && percent === null && (!target || target.done)) {
			await this.notifier.send(
				`ℹ️ ${position.symbol}: автор зафиксировал тейк ${take}, он уже взят`
			);
			return;
		}
		const wanted = percent
			? remaining.mul(percent).div(100)
			: target && !target.canceled
				? new Decimal(target.qty)
				: remaining.mul(0.4);
		let qty = roundDown(wanted, stepFromPrecision(info.quantityPrecision));
		if (qty.lt(info.minQty)) return;
		if (qty.gte(remaining)) qty = remaining;

		if (target && !target.done && !target.canceled) {
			if (target.exchangeOrderId) {
				await this.exchange
					.cancelAlgo(target.exchangeOrderId)
					.catch(() => undefined);
			}
			await this.prisma.order.update({
				where: { id: target.id },
				data: { status: 'CANCELED' }
			});
		}
		const fixClientId = clientId(position.id, 'f');
		const orderId = await this.exchange.closePosition(
			position.symbol,
			position.side,
			formatQty(qty, info.quantityPrecision),
			fixClientId
		);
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
			`✂️ ${position.symbol}: автор зафиксировал ${percent ? `${percent}%` : take ? `тейк ${take}` : 'часть'}, закрываю ${qty.toString()} по рынку`
		);
	}

	async close(positionId: number, reason: string) {
		const position = await this.prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		if (position.status === 'PENDING') {
			if (position.entryOrderId) {
				await this.exchange.cancelOrder(position.symbol, position.entryOrderId);
			}
			await this.prisma.position.update({
				where: { id: positionId },
				data: { status: 'CANCELLED', closedAt: new Date() }
			});
			await this.notifier.send(
				`🚫 ${position.symbol}: вход отменён, ${reason}`
			);
			return;
		}
		const remaining = new Decimal(position.remainingQty.toString());
		if (remaining.lte(0)) return;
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
			`🔴 ${position.symbol}: закрываю по рынку, ${reason}`
		);
	}
}
