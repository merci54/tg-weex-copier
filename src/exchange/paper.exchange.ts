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
	Fill,
	LivePosition,
	OrderState,
	ProtectOrder,
	WaitingOrder
} from './exchange.types';

interface PaperOrder {
	clientId?: string;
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
	clientId?: string;
	symbol: string;
	side: Side;
	planType: 'TAKE_PROFIT' | 'STOP_LOSS';
	trigger: number;
	qty: number | null;
	active: boolean;
}

type PaperFill = Fill & { symbol: string };

interface PaperState {
	balance: number;
	nextId: number;
	orders: [string, PaperOrder][];
	algos: [string, PaperAlgo][];
	positions: [string, ExchangePosition][];
	leverage: [string, number][];
	fills?: PaperFill[];
}

export interface PaperOptions {
	stateFile?: string;
}

type PriceSource = Pick<
	ExchangeClient,
	'symbolInfo' | 'lastPrice' | 'whyNotTradable' | 'manualInfo'
>;

const DEFAULT_FEE = 0.0008;
const KEEP_FILLS = 1000;

export class PaperExchange implements ExchangeClient {
	readonly name = 'paper';
	private readonly logger = new Logger(PaperExchange.name);
	private readonly stateFile: string;
	private nextId = 1;
	private orders = new Map<string, PaperOrder>();
	private algos = new Map<string, PaperAlgo>();
	private held = new Map<string, ExchangePosition>();
	private leverage = new Map<string, number>();
	private trades: PaperFill[] = [];

	constructor(
		private readonly prices: PriceSource,
		private money: number,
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
			this.money = state.balance;
			this.nextId = state.nextId;
			this.orders = new Map(state.orders);
			this.algos = new Map(state.algos);
			this.held = new Map(state.positions);
			this.leverage = new Map(state.leverage ?? []);
			this.trades = state.fills ?? [];
			this.logger.log(
				`paper state loaded: balance ${this.money}, ${this.held.size} positions`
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
			balance: this.money,
			nextId: this.nextId,
			orders: [...this.orders],
			algos: [...this.algos],
			positions: [...this.held],
			leverage: [...this.leverage],
			fills: this.trades.slice(-KEEP_FILLS)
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

	private async trade(
		orderId: string,
		symbol: string,
		positionSide: Side,
		side: 'BUY' | 'SELL',
		price: number,
		qty: number
	) {
		const commission = price * qty * (await this.feeRate(symbol));
		this.money -= commission;
		this.trades.push({
			orderId,
			symbol,
			positionSide,
			side,
			price,
			qty,
			commission,
			time: Date.now()
		});
	}

	async balance() {
		let margin = 0;
		for (const [key, position] of this.held) {
			const leverage = this.leverage.get(this.symbolOf(key)) || 1;
			margin += (position.entryPrice * position.size) / leverage;
		}
		for (const order of this.orders.values()) {
			if (order.status !== 'NEW' || order.type !== 'LIMIT') continue;
			const leverage = this.leverage.get(order.symbol) || 1;
			margin += (order.price * order.qty) / leverage;
		}
		return { total: this.money, available: this.money - margin };
	}

	async setLeverage(symbol: string, leverage: number) {
		this.leverage.set(symbol, leverage);
		this.save();
	}

	private async fill(id: string, order: PaperOrder, price: number) {
		order.status = 'FILLED';
		order.avgPrice = price;
		await this.trade(
			id,
			order.symbol,
			order.side,
			order.side === 'LONG' ? 'BUY' : 'SELL',
			price,
			order.qty
		);
		const key = this.key(order.symbol, order.side);
		const current = this.held.get(key);
		const size = (current?.size ?? 0) + order.qty;
		const entryPrice = current
			? (current.entryPrice * current.size + price * order.qty) / size
			: price;
		this.held.set(key, { size, entryPrice });
		const algo: PaperAlgo = {
			id: this.id(),
			clientId: `${order.clientId}sl`,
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
			clientId: order.clientOrderId,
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
			await this.fill(id, paper, price);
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
			clientId: order.clientOrderId,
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
		const stop = [...this.algos.values()].find(
			algo =>
				algo.active &&
				algo.symbol === symbol &&
				algo.side === side &&
				algo.planType === 'STOP_LOSS'
		);
		return stop ? this.waiting(stop) : null;
	}

	private waiting({ id, clientId, symbol, trigger }: PaperAlgo): WaitingOrder {
		return { id, clientId: clientId ?? '', symbol, trigger };
	}

	async waitingOrders() {
		return [...this.algos.values()]
			.filter(algo => algo.active)
			.map(algo => this.waiting(algo));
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
				await this.fill(orderId, order, order.price);
				this.save();
			}
		}
		return {
			status: order.status,
			executedQty: order.status === 'FILLED' ? order.qty : 0,
			avgPrice: order.avgPrice,
			clientId: order.clientId
		};
	}

	async findOrder(symbol: string, clientOrderId: string) {
		// WEEX keeps a filled take in the history too
		for (const [id, order] of [...this.orders, ...this.algos]) {
			if (order.symbol === symbol && order.clientId === clientOrderId)
				return id;
		}
		return null;
	}

	async fills(symbol: string, since: number) {
		return this.trades.filter(
			fill => fill.symbol === symbol && fill.time >= since
		);
	}

	private async reduce(
		orderId: string,
		symbol: string,
		side: Side,
		qty: number,
		price: number
	) {
		const key = this.key(symbol, side);
		const position = this.held.get(key);
		if (!position) return;
		const closed = Math.min(qty, position.size);
		const diff =
			side === 'LONG'
				? price - position.entryPrice
				: position.entryPrice - price;
		this.money += diff * closed;
		await this.trade(
			orderId,
			symbol,
			side,
			side === 'LONG' ? 'SELL' : 'BUY',
			price,
			closed
		);
		position.size = Number((position.size - closed).toFixed(10));
		if (position.size <= 0) {
			this.held.delete(key);
			this.deactivate(symbol, side);
		}
	}

	async positions() {
		const open: LivePosition[] = [];
		for (const key of [...this.held.keys()]) {
			const symbol = this.symbolOf(key);
			const side = key.slice(symbol.length + 1) as Side;
			const position = await this.position(symbol, side);
			if (position) open.push({ symbol, side, ...position });
		}
		return open;
	}

	async position(symbol: string, side: Side) {
		const key = this.key(symbol, side);
		if (!this.held.has(key)) return null;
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
			const position = this.held.get(key);
			if (!position || !algo.active) continue;
			algo.active = false;
			const fillPrice =
				side === 'LONG'
					? Math.min(algo.trigger, price)
					: Math.max(algo.trigger, price);
			await this.reduce(
				algo.id,
				symbol,
				side,
				algo.qty ?? position.size,
				fillPrice
			);
		}
		if (triggered.length) this.save();
		const position = this.held.get(key);
		return position ? { ...position } : null;
	}

	async closePosition(
		symbol: string,
		side: Side,
		qty: string,
		clientId?: string
	) {
		const position = this.held.get(this.key(symbol, side));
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
		const id = this.id();
		// A close whose answer was lost is found by this row
		this.orders.set(id, {
			clientId,
			symbol,
			side,
			type: 'MARKET',
			price: 0,
			qty: amount,
			stopPrice: 0,
			status: 'FILLED',
			avgPrice: price
		});
		await this.reduce(id, symbol, side, amount, price);
		this.save();
		return id;
	}
}
