import { Side } from '../parser/signal.types';

export const EXCHANGE = Symbol('EXCHANGE');

export interface SymbolInfo {
	symbol: string;
	pricePrecision: number;
	quantityPrecision: number;
	minQty: number;
	/** The biggest order and position WEEX allows, if it says so */
	maxQty?: number;
	maxLeverage: number;
	takerFee: number;
}

export interface ExchangePosition {
	size: number;
	entryPrice: number;
}

export interface LivePosition extends ExchangePosition {
	symbol: string;
	side: Side;
}

/** In USDT, the margin of open trades is not available */
export interface Balance {
	total: number;
	available: number;
}

/** A stop or a take that waits on the exchange */
export interface WaitingOrder {
	id: string;
	clientId: string;
	symbol: string;
	trigger: number;
}

export interface OrderState {
	status:
		| 'NEW'
		| 'PARTIALLY_FILLED'
		| 'FILLED'
		| 'CANCELED'
		| 'REJECTED'
		| 'EXPIRED'
		| string;
	executedQty: number;
	avgPrice: number;
	/** Our own id of the order */
	clientId?: string;
}

export interface Fill {
	orderId: string;
	side: string;
	positionSide: string;
	price: number;
	qty: number;
	commission: number;
	time: number;
}

export interface EntryOrder {
	symbol: string;
	side: Side;
	qty: string;
	type: 'MARKET' | 'LIMIT';
	price?: string;
	stopPrice: string;
	clientOrderId: string;
}

export interface ProtectOrder {
	symbol: string;
	side: Side;
	triggerPrice: string;
	qty?: string;
	clientOrderId: string;
}

export interface ExchangeClient {
	readonly name: string;
	symbolInfo(symbol: string): Promise<SymbolInfo | null>;
	whyNotTradable?(symbol: string): Promise<string | null>;
	manualInfo?(symbol: string): Promise<SymbolInfo | null>;
	lastPrice(symbol: string): Promise<number>;
	balance(): Promise<Balance>;
	setLeverage(symbol: string, leverage: number): Promise<void>;
	placeEntry(order: EntryOrder): Promise<string>;
	placeTakeProfit(order: ProtectOrder): Promise<string>;
	placeStopLoss(order: ProtectOrder): Promise<string>;
	findStopLoss(symbol: string, side: Side): Promise<WaitingOrder | null>;
	waitingOrders(): Promise<WaitingOrder[]>;
	moveStop(orderId: string, triggerPrice: string): Promise<void>;
	cancelOrder(symbol: string, orderId: string): Promise<void>;
	cancelAlgo(orderId: string): Promise<void>;
	cancelProtectOrders(symbol: string, side: Side): Promise<void>;
	order(symbol: string, orderId: string): Promise<OrderState>;
	findOrder(symbol: string, clientOrderId: string): Promise<string | null>;
	positions(): Promise<LivePosition[]>;
	position(symbol: string, side: Side): Promise<ExchangePosition | null>;
	fills(symbol: string, since: number): Promise<Fill[]>;
	closePosition(
		symbol: string,
		side: Side,
		qty: string,
		clientOrderId: string
	): Promise<string>;
}
