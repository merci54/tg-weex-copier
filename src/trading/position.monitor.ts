import { closeMessage, fillMessage, partMessage } from './messages';
import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnModuleDestroy
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { AppConfig } from '../config/app.config';
import { EXCHANGE, type ExchangeClient } from '../exchange/exchange.types';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
	breakevenPrice,
	formatQty,
	pnl,
	roundPrice,
	splitQty,
	stepFromPrecision,
	takeSplit
} from '../risk/risk';
import { NotifierService } from '../telegram/notifier.service';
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
		private readonly notifier: NotifierService
	) {}

	onApplicationBootstrap() {
		this.timer = setInterval(
			() => void this.tick(),
			this.config.positionPollMs
		);
	}

	onModuleDestroy() {
		if (this.timer) clearInterval(this.timer);
	}

	async tick() {
		if (this.running) return;
		this.running = true;
		try {
			const positions = await this.prisma.position.findMany({
				where: { status: { in: ACTIVE_STATUSES } },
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
					this.logger.warn(
						`${position.symbol} #${position.id}: ${(error as Error).message}`
					);
				}
			}
		} finally {
			this.running = false;
		}
	}

	private async checkPending(position: ActivePosition) {
		if (!position.entryOrderId) return;
		const state = await this.exchange.order(
			position.symbol,
			position.entryOrderId
		);
		if (state.status === 'FILLED') {
			return this.onFilled(position, state.avgPrice, state.executedQty);
		}
		if (['CANCELED', 'REJECTED', 'EXPIRED'].includes(state.status)) {
			await this.prisma.position.update({
				where: { id: position.id },
				data: { status: 'CANCELLED', closedAt: new Date() }
			});
			await this.notifier.send(
				`🚫 ${position.symbol}: entry order ${state.status.toLowerCase()}`
			);
			return;
		}
		const ageMin = (Date.now() - position.createdAt.getTime()) / 60000;
		if (ageMin < this.config.risk.limitOrderTtlMin) return;

		await this.exchange.cancelOrder(position.symbol, position.entryOrderId);
		const after = await this.exchange.order(
			position.symbol,
			position.entryOrderId
		);
		if (after.executedQty > 0) {
			return this.onFilled(position, after.avgPrice, after.executedQty);
		}
		await this.prisma.position.update({
			where: { id: position.id },
			data: { status: 'CANCELLED', closedAt: new Date() }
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
		const live = await this.exchange.position(position.symbol, position.side);
		const entryPrice =
			avgPrice ||
			live?.entryPrice ||
			(await this.exchange.lastPrice(position.symbol));
		const qty = new Decimal(
			live?.size || executedQty || position.qty.toString()
		);

		let slOrderId = await this.exchange.findStopLoss(
			position.symbol,
			position.side
		);
		if (slOrderId) {
			const trigger = roundPrice(
				position.stopPrice.toString(),
				info.pricePrecision
			).toString();
			await this.exchange.moveStop(slOrderId, trigger).catch(() => undefined);
		}
		if (!slOrderId) {
			try {
				slOrderId = await this.exchange.placeStopLoss({
					symbol: position.symbol,
					side: position.side,
					triggerPrice: roundPrice(
						position.stopPrice.toString(),
						info.pricePrecision
					).toString(),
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
				throw error;
			}
		}

		await this.prisma.position.update({
			where: { id: position.id },
			data: {
				status: 'OPEN',
				entryPrice,
				qty: qty.toString(),
				remainingQty: qty.toString(),
				slOrderId,
				openedAt: new Date()
			}
		});

		const targets = (position.signal.targets as number[]) ?? [];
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

	private async checkOpen(position: ActivePosition) {
		if (!position.entryPrice) return;
		const live = await this.exchange.position(position.symbol, position.side);
		const remaining = new Decimal(position.remainingQty.toString());
		const entry = position.entryPrice.toString();
		const price = await this.exchange.lastPrice(position.symbol);
		const realized = new Decimal(position.pnlUsd?.toString() ?? 0);

		if (!live || live.size <= 0) {
			const total = realized.plus(pnl(position.side, entry, price, remaining));
			const resultR = total.div(position.riskUsd.toString());
			await this.exchange
				.cancelProtectOrders(position.symbol, position.side)
				.catch(() => undefined);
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
			await this.notifier.sendHtml(
				closeMessage({
					side: position.side,
					symbol: position.symbol,
					entry: Number(entry),
					exit: price,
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
		const partPnl = pnl(position.side, entry, price, closed);
		const data: Prisma.PositionUpdateInput = {
			remainingQty: size.toString(),
			pnlUsd: realized.plus(partPnl).toDecimalPlaces(8).toString()
		};
		const inProfit =
			position.side === 'LONG' ? price > Number(entry) : price < Number(entry);
		let note = '';

		if (position.status === 'OPEN' && inProfit) {
			data.status = 'TP1_HIT';
			if (position.signal.channel.breakevenAfterTp1 && position.slOrderId) {
				const info = await this.exchange.symbolInfo(position.symbol);
				const be = breakevenPrice(
					position.side,
					entry,
					this.config.risk.feeRate
				);
				const beValid = position.side === 'LONG' ? be.lt(price) : be.gt(price);
				const trigger = roundPrice(
					beValid ? be : entry,
					info?.pricePrecision ?? 8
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
				price,
				partPnl: partPnl.toNumber(),
				realized: realized.plus(partPnl).toNumber(),
				riskUsd: Number(position.riskUsd),
				note
			})
		);
	}
}
