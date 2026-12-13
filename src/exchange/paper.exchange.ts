import { Logger } from '@nestjs/common';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';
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

interface PaperState {
	balance: number;
	nextId: number;
	orders: [string, PaperOrder][];
	algos: [string, PaperAlgo][];
	positions: [string, ExchangePosition][];
	leverage: [string, number][];
}

export interface PaperOptions {
	stateFile?: string;
}

type PriceSource = Pick<
	ExchangeClient,
	'symbolInfo' | 'lastPrice' | 'whyNotTradable' | 'manualInfo'
>;

const DEFAULT_FEE = 0.0008;

export class PaperExchange implements ExchangeClient {
	readonly name = 'paper';
	private readonly logger = new Logger(PaperExchange.name);
	private readonly stateFile: string;
	private nextId = 1;
	private orders = new Map<string, PaperOrder>();
	private algos = new Map<string, PaperAlgo>();
	private positions = new Map<string, ExchangePosition>();
	private leverage = new Map<string, number>();

	constructor(
		private readonly prices: PriceSource,
		private balance: number,
		options: PaperOptions = {}
	) {
		this.stateFile = resolve(
			options.stateFile ??
				process.env.PAPER_STATE_FILE ??
				'data/paper-state.json'
		);
		this.load();
	}

	private load() {
		if (!existsSync(this.stateFile)) return;
		try {
			const state = JSON.parse(
				readFileSync(this.stateFile, 'utf8')
			) as PaperState;
			if (
				typeof state.balance !== 'number' ||
				typeof state.nextId !== 'number' ||
				!Array.isArray(state.orders) ||
				!Array.isArray(state.algos) ||
				!Array.isArray(state.positions)
			) {
				throw new Error('unexpected shape');
			}
			this.balance = state.balance;
			this.nextId = state.nextId;
			this.orders = new Map(state.orders);
			this.algos = new Map(state.algos);
			this.positions = new Map(state.positions);
			this.leverage = new Map(state.leverage ?? []);
			this.logger.log(
				`paper state loaded: balance ${this.balance}, ${this.positions.size} positions`
			);
		} catch (error) {
			const backup = `${this.stateFile}.corrupt-${Date.now()}`;
			this.logger.error(
				`paper state ${this.stateFile} is corrupt (${(error as Error).message}), moved to ${backup}, starting fresh`
			);
			try {
				renameSync(this.stateFile, backup);
			} catch {
				this.logger.warn(`could not move ${this.stateFile}`);
			}
		}
	}

	private save() {
		const state: PaperState = {
			balance: this.balance,
			nextId: this.nextId,
			orders: [...this.orders],
			algos: [...this.algos],
			positions: [...this.positions],
			leverage: [...this.leverage]
		};
		const tmp = `${this.stateFile}.tmp`;
		mkdirSync(dirname(this.stateFile), { recursive: true });
		writeFileSync(tmp, JSON.stringify(state));
		renameSync(tmp, this.stateFile);
	}

	private id() {
		return `paper-${Date.now()}-${this.nextId++}`;
	}

	private key(symbol: string, side: Side) {
		return `${symbol}:${side}`;
	}

	private symbolOf(key: string) {
		return key.slice(0, key.lastIndexOf(':'));
	}

	symbolInfo(symbol: string) {
		return this.prices.symbolInfo(symbol);
	}

	async manualInfo(symbol: string) {
		return (await this.prices.manualInfo?.(symbol)) ?? null;
	}

	async whyNotTradable(symbol: string) {
		return (await this.prices.whyNotTradable?.(symbol)) ?? null;
	}

	lastPrice(symbol: string) {
		return this.prices.lastPrice(symbol);
	}

	private async feeRate(symbol: string) {
		try {
			const info = await this.prices.symbolInfo(symbol);
			return info?.takerFee || DEFAULT_FEE;
		} catch {
			return DEFAULT_FEE;
		}
	}

	private async chargeFee(symbol: string, price: number, qty: number) {
		this.balance -= price * qty * (await this.feeRate(symbol));
	}

	async availableUsdt() {
		let margin = 0;
		for (const [key, position] of this.positions) {
			const leverage = this.leverage.get(this.symbolOf(key)) || 1;
			margin += (position.entryPrice * position.size) / leverage;
		}
		for (const order of this.orders.values()) {
			if (order.status !== 'NEW' || order.type !== 'LIMIT') continue;
			const leverage = this.leverage.get(order.symbol) || 1;
			margin += (order.price * order.qty) / leverage;
		}
		return this.balance - margin;
	}

	async setLeverage(symbol: string, leverage: number) {
		this.leverage.set(symbol, leverage);
		this.save();
	}

	private async fill(order: PaperOrder, price: number) {
		order.status = 'FILLED';
		order.avgPrice = price;
		await this.chargeFee(order.symbol, price, order.qty);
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
		if (order.type === 'MARKET') {
			const price = await this.lastPrice(order.symbol);
			this.orders.set(id, paper);
			await this.fill(paper, price);
		} else {
			this.orders.set(id, paper);
		}
		this.save();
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
		this.save();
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

	private activeAlgo(orderId: string) {
		const algo = this.algos.get(orderId);
		if (!algo) throw new Error(`paper: unknown algo order ${orderId}`);
		if (!algo.active)
			throw new Error(`paper: algo order ${orderId} is not active`);
		return algo;
	}

	async moveStop(orderId: string, triggerPrice: string) {
		const algo = this.activeAlgo(orderId);
		algo.trigger = Number(triggerPrice);
		this.save();
	}

	async cancelOrder(_symbol: string, orderId: string) {
		const order = this.orders.get(orderId);
		if (!order) throw new Error(`paper: unknown order ${orderId}`);
		if (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED') {
			throw new Error(
				`paper: order ${orderId} is ${order.status}, cannot cancel`
			);
		}
		order.status = 'CANCELED';
		this.save();
	}

	async cancelAlgo(orderId: string) {
		const algo = this.activeAlgo(orderId);
		algo.active = false;
		this.save();
	}

	private deactivate(symbol: string, side: Side) {
		for (const algo of this.algos.values()) {
			if (algo.symbol === symbol && algo.side === side) algo.active = false;
		}
	}

	async cancelProtectOrders(symbol: string, side: Side) {
		this.deactivate(symbol, side);
		this.save();
	}

	async order(symbol: string, orderId: string): Promise<OrderState> {
		const order = this.orders.get(orderId);
		if (!order) return { status: 'CANCELED', executedQty: 0, avgPrice: 0 };
		if (order.status === 'NEW' && order.type === 'LIMIT') {
			const price = await this.lastPrice(symbol);
			const reached =
				order.side === 'LONG' ? price <= order.price : price >= order.price;
			if (reached) {
				await this.fill(order, order.price);
				this.save();
			}
		}
		return {
			status: order.status,
			executedQty: order.status === 'FILLED' ? order.qty : 0,
			avgPrice: order.avgPrice
		};
	}

	private async reduce(symbol: string, side: Side, qty: number, price: number) {
		const key = this.key(symbol, side);
		const position = this.positions.get(key);
		if (!position) return;
		const closed = Math.min(qty, position.size);
		const diff =
			side === 'LONG'
				? price - position.entryPrice
				: position.entryPrice - price;
		this.balance += diff * closed;
		await this.chargeFee(symbol, price, closed);
		position.size = Number((position.size - closed).toFixed(10));
		if (position.size <= 0) {
			this.positions.delete(key);
			this.deactivate(symbol, side);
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
			const fillPrice =
				side === 'LONG'
					? Math.min(algo.trigger, price)
					: Math.max(algo.trigger, price);
			await this.reduce(symbol, side, algo.qty ?? position.size, fillPrice);
		}
		if (triggered.length) this.save();
		const position = this.positions.get(key);
		return position ? { ...position } : null;
	}

	async closePosition(symbol: string, side: Side, qty: string) {
		const position = this.positions.get(this.key(symbol, side));
		if (!position)
			throw new Error(`paper: no ${side} position on ${symbol} to close`);
		const amount = Number(qty);
		if (!(amount > 0)) throw new Error(`paper: invalid close quantity ${qty}`);
		if (amount > position.size + 1e-9) {
			throw new Error(
				`paper: close ${qty} exceeds ${side} position ${position.size} on ${symbol}`
			);
		}
		const price = await this.lastPrice(symbol);
		await this.reduce(symbol, side, amount, price);
		const id = this.id();
		this.save();
		return id;
	}
}
