import { Logger } from '@nestjs/common';
import { Side } from '../parser/signal.types';
import {
	EntryOrder,
	ExchangeClient,
	ExchangePosition,
	OrderState,
	ProtectOrder
} from './exchange.types';

interface PaperOrder {
	symbol: string;
	side: Side;
	type: 'MARKET' | 'LIMIT';
	price: number;
	qty: number;
	stopPrice: number;
	status: OrderState['status'];
	avgPrice: number;
}

interface PaperAlgo {
	id: string;
	symbol: string;
	side: Side;
	planType: 'TAKE_PROFIT' | 'STOP_LOSS';
	trigger: number;
	qty: number | null;
	active: boolean;
}

type PriceSource = Pick<ExchangeClient, 'symbolInfo' | 'lastPrice'>;

export class PaperExchange implements ExchangeClient {
	readonly name = 'paper';
	private readonly logger = new Logger(PaperExchange.name);
	private nextId = 1;
	private orders = new Map<string, PaperOrder>();
	private algos = new Map<string, PaperAlgo>();
	private positions = new Map<string, ExchangePosition>();

	constructor(
		private readonly prices: PriceSource,
		private balance: number
	) {}

	private id() {
		return `paper-${Date.now()}-${this.nextId++}`;
	}

	private key(symbol: string, side: Side) {
		return `${symbol}:${side}`;
	}

	symbolInfo(symbol: string) {
		return this.prices.symbolInfo(symbol);
	}

	lastPrice(symbol: string) {
		return this.prices.lastPrice(symbol);
	}

	async availableUsdt() {
		return this.balance;
	}

	async setLeverage() {}

	private fill(order: PaperOrder, price: number) {
		order.status = 'FILLED';
		order.avgPrice = price;
		const key = this.key(order.symbol, order.side);
		const current = this.positions.get(key);
		const size = (current?.size ?? 0) + order.qty;
		const entryPrice = current
			? (current.entryPrice * current.size + price * order.qty) / size
			: price;
		this.positions.set(key, { size, entryPrice });
		const algo: PaperAlgo = {
			id: this.id(),
			symbol: order.symbol,
			side: order.side,
			planType: 'STOP_LOSS',
			trigger: order.stopPrice,
			qty: null,
			active: true
		};
		this.algos.set(algo.id, algo);
	}

	async placeEntry(order: EntryOrder) {
		const id = this.id();
		const paper: PaperOrder = {
			symbol: order.symbol,
			side: order.side,
			type: order.type,
			price: Number(order.price ?? 0),
			qty: Number(order.qty),
			stopPrice: Number(order.stopPrice),
			status: 'NEW',
			avgPrice: 0
		};
		this.orders.set(id, paper);
		if (order.type === 'MARKET') {
			this.fill(paper, await this.lastPrice(order.symbol));
		}
		this.logger.log(
			`entry ${order.side} ${order.qty} ${order.symbol} ${order.type}`
		);
		return id;
	}

	private addAlgo(planType: PaperAlgo['planType'], order: ProtectOrder) {
		const algo: PaperAlgo = {
			id: this.id(),
			symbol: order.symbol,
			side: order.side,
			planType,
			trigger: Number(order.triggerPrice),
			qty: order.qty ? Number(order.qty) : null,
			active: true
		};
		this.algos.set(algo.id, algo);
		return algo.id;
	}

	async placeTakeProfit(order: ProtectOrder) {
		return this.addAlgo('TAKE_PROFIT', order);
	}

	async placeStopLoss(order: ProtectOrder) {
		return this.addAlgo('STOP_LOSS', order);
	}

	async findStopLoss(symbol: string, side: Side) {
		for (const algo of this.algos.values()) {
			if (
				algo.active &&
				algo.symbol === symbol &&
				algo.side === side &&
				algo.planType === 'STOP_LOSS'
			) {
				return algo.id;
			}
		}
		return null;
	}

	async moveStop(orderId: string, triggerPrice: string) {
		const algo = this.algos.get(orderId);
		if (algo) algo.trigger = Number(triggerPrice);
	}

	async cancelOrder(_symbol: string, orderId: string) {
		const order = this.orders.get(orderId);
		if (order && order.status === 'NEW') order.status = 'CANCELED';
	}

	async cancelAlgo(orderId: string) {
		const algo = this.algos.get(orderId);
		if (algo) algo.active = false;
	}

	async cancelProtectOrders(symbol: string, side: Side) {
		for (const algo of this.algos.values()) {
			if (algo.symbol === symbol && algo.side === side) algo.active = false;
		}
	}

	async order(symbol: string, orderId: string): Promise<OrderState> {
		const order = this.orders.get(orderId);
		if (!order) return { status: 'CANCELED', executedQty: 0, avgPrice: 0 };
		if (order.status === 'NEW' && order.type === 'LIMIT') {
			const price = await this.lastPrice(symbol);
			const reached =
				order.side === 'LONG' ? price <= order.price : price >= order.price;
			if (reached) this.fill(order, order.price);
		}
		return {
			status: order.status,
			executedQty: order.status === 'FILLED' ? order.qty : 0,
			avgPrice: order.avgPrice
		};
	}

	private reduce(symbol: string, side: Side, qty: number, price: number) {
		const key = this.key(symbol, side);
		const position = this.positions.get(key);
		if (!position) return;
		const closed = Math.min(qty, position.size);
		const diff =
			side === 'LONG'
				? price - position.entryPrice
				: position.entryPrice - price;
		this.balance += diff * closed;
		position.size = Number((position.size - closed).toFixed(10));
		if (position.size <= 0) {
			this.positions.delete(key);
			void this.cancelProtectOrders(symbol, side);
		}
	}

	async position(symbol: string, side: Side) {
		const key = this.key(symbol, side);
		if (!this.positions.has(key)) return null;
		const price = await this.lastPrice(symbol);
		const triggered = [...this.algos.values()]
			.filter(
				algo => algo.active && algo.symbol === symbol && algo.side === side
			)
			.filter(algo => {
				const up = price >= algo.trigger;
				const down = price <= algo.trigger;
				if (algo.planType === 'STOP_LOSS') return side === 'LONG' ? down : up;
				return side === 'LONG' ? up : down;
			})
			.sort((a, b) =>
				a.planType === 'STOP_LOSS' ? -1 : b.planType === 'STOP_LOSS' ? 1 : 0
			);
		for (const algo of triggered) {
			const position = this.positions.get(key);
			if (!position || !algo.active) continue;
			algo.active = false;
			this.reduce(symbol, side, algo.qty ?? position.size, algo.trigger);
		}
		const position = this.positions.get(key);
		return position ? { ...position } : null;
	}

	async closePosition(symbol: string, side: Side, qty: string) {
		this.reduce(symbol, side, Number(qty), await this.lastPrice(symbol));
		return this.id();
	}
}
