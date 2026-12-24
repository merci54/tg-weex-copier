import { Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';
import { AppConfig } from '../config/app.config';
import { Side } from '../parser/signal.types';
import {
	EntryOrder,
	ExchangeClient,
	Fill,
	LivePosition,
	OrderState,
	ProtectOrder,
	SymbolInfo,
	WaitingOrder
} from './exchange.types';
import { weexHeaders } from './weex.signer';

export class WeexError extends Error {
	constructor(
		readonly code: number | string,
		message: string,
		readonly path: string,
		readonly status = 200
	) {
		super(`WEEX ${path}: ${code} ${message}`);
	}
}

const NO_ORDER_ID = 'NO_ORDER_ID';

/** No answer, an unreadable one, or one that says "try later" */
function isTemporary(error: unknown) {
	if (!(error instanceof WeexError)) return true;
	const code = Number(error.code);
	return (
		error.status >= 500 ||
		error.status === 429 ||
		code === 200 ||
		code === 429 ||
		code >= 500 ||
		code === -1000 ||
		code === -1054
	);
}

/** WEEX said a clear no, so the order does not exist */
export function isRefused(error: unknown) {
	return (
		error instanceof WeexError &&
		error.code !== NO_ORDER_ID &&
		!isTemporary(error)
	);
}

/** How WEEX says "nothing" is not documented, so an empty answer is a list too */
function list<T>(data: T[] | null, path: string): T[] {
	if (Array.isArray(data)) return data;
	if (!data || !Object.keys(data).length) return [];
	throw new WeexError('BAD_RESPONSE', 'answer is not a list', path);
}

interface WeexSymbol {
	symbol: string;
	pricePrecision: number;
	quantityPrecision: number;
	minOrderSize: number;
	contractVal: number;
	maxOrderSize?: number;
	maxPositionSize?: number;
	marketOpenLimitSize?: number;
	maxLeverage: number;
	takerFeeRate?: number;
}

interface WeexOrderResult {
	orderId?: string | number;
	success?: boolean;
	errorCode?: string | number;
	errorMessage?: string;
}

type Query = Record<string, string | number | undefined>;

interface Options {
	query?: Query;
	body?: object;
	auth?: boolean;
	repeat?: boolean;
}

const STOP_TYPES = new Set(['STOP', 'STOP_MARKET']);
const OUR_STOP = /^cp\d+-[es]-/;
const FILLS_LIMIT = 100;
const FILLS_RANGE_MS = 7 * 24 * 3600_000 - 60_000;
const MAX_FILL_PAGES = 60;

const NUMBER = /-?\d+(\.\d+)?([eE][+-]?\d+)?/y;

export function quoteBigInts(text: string) {
	let out = '';
	let inString = false;
	let last = '';
	let i = 0;
	while (i < text.length) {
		const char = text[i];
		if (inString) {
			out += char;
			if (char === '\\') {
				out += text[i + 1] ?? '';
				i += 2;
				continue;
			}
			if (char === '"') {
				inString = false;
				last = char;
			}
			i++;
			continue;
		}
		if (char === '"') {
			inString = true;
			out += char;
			i++;
			continue;
		}
		if (char === '-' || (char >= '0' && char <= '9')) {
			NUMBER.lastIndex = i;
			const match = NUMBER.exec(text);
			if (match) {
				const token = match[0];
				const integer = !match[1] && !match[2];
				const digits = token.replace('-', '').length;
				out +=
					integer &&
					digits >= 16 &&
					(last === ':' || last === '[' || last === ',')
						? `"${token}"`
						: token;
				last = '0';
				i += token.length;
				continue;
			}
		}
		if (!/\s/.test(char)) last = char;
		out += char;
		i++;
	}
	return out;
}

function waitingOrder(item: Record<string, unknown>): WaitingOrder {
	return {
		id: String(item.algoId ?? item.orderId),
		clientId: String(item.clientAlgoId ?? ''),
		symbol: String(item.symbol ?? ''),
		trigger: Number(item.triggerPrice)
	};
}

/** A missing or zero limit means there is none */
function maxQty(item: WeexSymbol) {
	const limits = [
		item.maxOrderSize,
		item.maxPositionSize,
		item.marketOpenLimitSize
	].filter(limit => Number(limit) > 0);
	return limits.length ? Math.min(...limits.map(Number)) : undefined;
}

const openSide = (side: Side) => (side === 'LONG' ? 'BUY' : 'SELL');
const closeSide = (side: Side) => (side === 'LONG' ? 'SELL' : 'BUY');

@Injectable()
export class WeexClient implements ExchangeClient {
	readonly name = 'weex';
	private readonly logger = new Logger(WeexClient.name);
	private symbols = new Map<string, SymbolInfo>();
	private apiSymbols = new Set<string>();
	private symbolsLoadedAt = 0;
	private prices = new Map<string, { at: number; price: Promise<number> }>();

	constructor(private readonly config: AppConfig) {}

	get hasKeys() {
		const { apiKey, apiSecret, passphrase } = this.config.weex;
		return Boolean(apiKey && apiSecret && passphrase);
	}

	/** Orders are never repeated: one that timed out may still be accepted */
	private async request<T>(
		method: 'GET' | 'POST' | 'DELETE',
		path: string,
		options: Options = {}
	): Promise<T> {
		const repeat = method === 'GET' || options.repeat;
		try {
			return await this.send<T>(method, path, options, repeat ? 5000 : 10_000);
		} catch (error) {
			if (!repeat || !isTemporary(error)) throw error;
			await new Promise(resolve => setTimeout(resolve, 1000));
			return this.send<T>(method, path, options, 10_000);
		}
	}

	private async send<T>(
		method: 'GET' | 'POST' | 'DELETE',
		path: string,
		options: Options,
		limitMs: number
	): Promise<T> {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(options.query ?? {})) {
			if (value !== undefined) params.set(key, String(value));
		}
		const query = params.toString();
		const body = options.body ? JSON.stringify(options.body) : '';
		const { baseUrl, ...keys } = this.config.weex;
		const headers: Record<string, string> = {
			'Content-Type': 'application/json'
		};

		if (options.auth !== false) {
			if (!this.hasKeys)
				throw new WeexError('NO_KEYS', 'API keys are not set', path);
			Object.assign(headers, weexHeaders(keys, method, path, query, body));
		}

		const url = `${baseUrl}${path}${query ? `?${query}` : ''}`;
		const response = await fetch(url, {
			method,
			headers,
			body: body || undefined,
			signal: AbortSignal.timeout(limitMs)
		});
		const text = await response.text();
		let data: unknown;
		try {
			data = text ? JSON.parse(quoteBigInts(text)) : null;
		} catch {
			throw new WeexError(response.status, text.slice(0, 200), path);
		}
		const error = data as { code?: number | string; msg?: string } | null;
		if (
			!response.ok ||
			(error &&
				typeof error === 'object' &&
				'code' in error &&
				'msg' in error &&
				Number(error.code) !== 0 &&
				Number(error.code) !== 200)
		) {
			throw new WeexError(
				error?.code ?? response.status,
				error?.msg ?? text.slice(0, 200),
				path,
				response.status
			);
		}
		return data as T;
	}

	private checkOrder(
		result: WeexOrderResult | WeexOrderResult[],
		path: string
	) {
		const item = Array.isArray(result) ? result[0] : result;
		if (item?.success === false) {
			throw new WeexError(
				item.errorCode ?? 'UNKNOWN',
				item.errorMessage ?? 'order rejected',
				path
			);
		}
		if (!item?.orderId) {
			throw new WeexError(NO_ORDER_ID, 'answer has no order id', path);
		}
		return String(item.orderId);
	}

	/** Without a clear answer the order may still be there: look by our own id */
	private async placeOnce(
		path: string,
		body: object,
		find: () => Promise<string | null | undefined>
	) {
		try {
			const result = await this.request<WeexOrderResult | WeexOrderResult[]>(
				'POST',
				path,
				{ body }
			);
			return this.checkOrder(result, path);
		} catch (error) {
			if (isRefused(error)) throw error;
			await new Promise(resolve => setTimeout(resolve, 1000));
			const id = await find().catch(() => null);
			if (!id) throw error;
			this.logger.warn(
				`${path}: ${(error as Error).message}, but it is placed`
			);
			return id;
		}
	}

	private placeOrder(
		body: Record<string, unknown> & { symbol: string; newClientOrderId: string }
	) {
		return this.placeOnce('/capi/v3/order', body, () =>
			this.findOrder(body.symbol, body.newClientOrderId)
		);
	}

	private checkSuccess(
		result: WeexOrderResult | WeexOrderResult[] | null,
		path: string,
		message: string
	) {
		const items = Array.isArray(result) ? result : [result];
		const failed = items.find(item => item && item.success === false);
		if (failed) {
			throw new WeexError(
				failed.errorCode || 'UNKNOWN',
				failed.errorMessage || message,
				path
			);
		}
	}

	private async loadSymbols() {
		if (this.symbols.size && Date.now() - this.symbolsLoadedAt <= 3600_000)
			return;
		let data: { symbols: WeexSymbol[] };
		let apiSymbols: string[];
		try {
			[data, apiSymbols] = await Promise.all([
				this.request<{ symbols: WeexSymbol[] }>(
					'GET',
					'/capi/v3/market/exchangeInfo',
					{ auth: false }
				),
				this.request<string[]>('GET', '/capi/v3/market/apiTradingSymbols', {
					auth: false
				})
			]);
			if (!data?.symbols?.length || !list(apiSymbols, 'symbols').length) {
				throw new WeexError('BAD_RESPONSE', 'the list is empty', 'symbols');
			}
		} catch (error) {
			if (!this.symbols.size) throw error;
			this.logger.warn(
				`exchangeInfo refresh failed, using cached symbols: ${(error as Error).message}`
			);
			this.symbolsLoadedAt = Date.now() - 3540_000;
			return;
		}
		this.symbols = new Map(
			data.symbols.map(item => [
				item.symbol,
				{
					symbol: item.symbol,
					pricePrecision: Number(item.pricePrecision),
					quantityPrecision: Number(item.quantityPrecision),
					minQty: Math.max(
						Number(item.minOrderSize),
						Number(item.contractVal) || 0
					),
					maxQty: maxQty(item),
					maxLeverage: Number(item.maxLeverage),
					takerFee: Number(item.takerFeeRate ?? 0.0008)
				}
			])
		);
		this.apiSymbols = new Set(apiSymbols.map(String));
		this.symbolsLoadedAt = Date.now();
	}

	async symbolInfo(symbol: string) {
		await this.loadSymbols();
		if (!this.apiSymbols.has(symbol)) return null;
		return this.symbols.get(symbol) ?? null;
	}

	async manualInfo(symbol: string) {
		await this.loadSymbols();
		if (this.apiSymbols.has(symbol)) return null;
		return this.symbols.get(symbol) ?? null;
	}

	async whyNotTradable(symbol: string) {
		await this.loadSymbols();
		if (!this.symbols.has(symbol)) return 'not listed on WEEX';
		if (!this.apiSymbols.has(symbol))
			return 'listed on WEEX but not tradable via API';
		return null;
	}

	lastPrice(symbol: string) {
		const cached = this.prices.get(symbol);
		if (cached && Date.now() - cached.at < 1000) return cached.price;
		const price = this.fetchLastPrice(symbol);
		this.prices.set(symbol, { at: Date.now(), price });
		price.catch(() => {
			if (this.prices.get(symbol)?.price === price) this.prices.delete(symbol);
		});
		return price;
	}

	private async fetchLastPrice(symbol: string) {
		const data = await this.request<{ price: string }[]>(
			'GET',
			'/capi/v3/market/trades',
			{ query: { symbol, limit: 1 }, auth: false }
		);
		const price = Number(Array.isArray(data) ? data[0]?.price : undefined);
		if (!price)
			throw new WeexError('NO_PRICE', `no price for ${symbol}`, 'trades');
		return price;
	}

	async balance() {
		const data = await this.request<
			{ asset: string; balance: string; availableBalance: string }[]
		>('GET', '/capi/v3/account/balance');
		const usdt = list(data, 'balance').find(item => item.asset === 'USDT');
		const available = Number(usdt?.availableBalance);
		if (!usdt || !Number.isFinite(available)) {
			throw new WeexError(
				'BAD_RESPONSE',
				'no USDT balance (an empty futures wallet or a bad answer)',
				'balance'
			);
		}
		return { total: Number(usdt.balance), available };
	}

	async setLeverage(symbol: string, leverage: number) {
		let marginError: Error | null = null;
		try {
			await this.request('POST', '/capi/v3/account/marginType', {
				body: {
					symbol,
					marginType: 'ISOLATED',
					separatedType: 'COMBINED'
				},
				repeat: true
			});
		} catch (error) {
			marginError = error as Error;
			this.logger.warn(`marginType: ${marginError.message}`);
		}
		const result = await this.request<{ marginType?: string } | null>(
			'POST',
			'/capi/v3/account/leverage',
			{
				body: {
					symbol,
					marginType: 'ISOLATED',
					isolatedLongLeverage: String(leverage),
					isolatedShortLeverage: String(leverage)
				},
				repeat: true
			}
		);
		if (!marginError || result?.marginType === 'ISOLATED') return;
		const config = await this.request<{ marginType?: string }[]>(
			'GET',
			'/capi/v3/account/symbolConfig',
			{ query: { symbol } }
		);
		const current = Array.isArray(config)
			? config.find(item => item.marginType)?.marginType
			: undefined;
		if (!current) {
			this.logger.warn(
				`symbolConfig for ${symbol} has no marginType, assuming ISOLATED: ${marginError.message}`
			);
		}
		if (current && current !== 'ISOLATED') {
			throw new WeexError(
				'MARGIN_TYPE',
				`margin type is ${current ?? 'unknown'}, not ISOLATED: ${marginError.message}`,
				'marginType'
			);
		}
	}

	placeEntry(order: EntryOrder) {
		return this.placeOrder({
			symbol: order.symbol,
			side: openSide(order.side),
			positionSide: order.side,
			type: order.type,
			quantity: order.qty,
			newClientOrderId: order.clientOrderId,
			slTriggerPrice: order.stopPrice,
			SlWorkingType: 'MARK_PRICE',
			...(order.type === 'LIMIT'
				? { price: order.price, timeInForce: 'GTC' }
				: {})
		});
	}

	private placeTpSl(
		planType: 'TAKE_PROFIT' | 'STOP_LOSS',
		order: ProtectOrder
	) {
		const body: Record<string, string> = {
			symbol: order.symbol,
			clientAlgoId: order.clientOrderId,
			planType,
			triggerPrice: order.triggerPrice,
			positionSide: order.side,
			triggerPriceType:
				planType === 'STOP_LOSS' ? 'MARK_PRICE' : 'CONTRACT_PRICE'
		};
		if (order.qty) body.quantity = order.qty;
		return this.placeOnce('/capi/v3/placeTpSlOrder', body, async () => {
			const waiting = await this.waitingOrders();
			return waiting.find(item => item.clientId === order.clientOrderId)?.id;
		});
	}

	placeTakeProfit(order: ProtectOrder) {
		return this.placeTpSl('TAKE_PROFIT', order);
	}

	placeStopLoss(order: ProtectOrder) {
		return this.placeTpSl('STOP_LOSS', order);
	}

	private async openAlgoOrders(symbol?: string) {
		const orders = await this.request<Record<string, unknown>[]>(
			'GET',
			'/capi/v3/openAlgoOrders',
			{
				query: { symbol, limit: 100 }
			}
		);
		return list(orders, 'openAlgoOrders');
	}

	async waitingOrders(): Promise<WaitingOrder[]> {
		return (await this.openAlgoOrders()).map(waitingOrder);
	}

	async findStopLoss(symbol: string, side: Side) {
		const stops = (await this.openAlgoOrders(symbol)).filter(
			item =>
				STOP_TYPES.has(String(item.orderType).toUpperCase()) &&
				(!item.positionSide || item.positionSide === side) &&
				item.side !== openSide(side) &&
				(item.algoId ?? item.orderId) != null
		);
		const stop =
			stops.find(item => OUR_STOP.test(String(item.clientAlgoId ?? ''))) ??
			stops[0];
		return stop ? waitingOrder(stop) : null;
	}

	async moveStop(orderId: string, triggerPrice: string) {
		const result = await this.request<WeexOrderResult>(
			'POST',
			'/capi/v3/modifyTpSlOrder',
			{
				body: {
					orderId: String(orderId),
					triggerPrice,
					triggerPriceType: 'MARK_PRICE'
				},
				repeat: true
			}
		);
		if (result && result.success === false) {
			throw new WeexError(
				result.errorCode ?? 'UNKNOWN',
				result.errorMessage ?? 'modify failed',
				'modifyTpSlOrder'
			);
		}
	}

	async cancelOrder(symbol: string, orderId: string) {
		const result = await this.request<WeexOrderResult | WeexOrderResult[]>(
			'DELETE',
			'/capi/v3/order',
			{ query: { symbol, orderId: String(orderId) } }
		);
		this.checkSuccess(result, 'cancelOrder', 'cancel failed');
	}

	async cancelAlgo(orderId: string) {
		const result = await this.request<WeexOrderResult | WeexOrderResult[]>(
			'DELETE',
			'/capi/v3/algoOrder',
			{ query: { orderId: String(orderId) } }
		);
		this.checkSuccess(result, 'cancelAlgo', 'cancel failed');
	}

	async cancelProtectOrders(symbol: string, side: Side) {
		const orders = await this.openAlgoOrders(symbol);
		const failures: string[] = [];
		for (const item of orders) {
			if (item.positionSide && item.positionSide !== side) continue;
			const id = item.algoId ?? item.orderId;
			if (id == null || id === '') continue;
			try {
				await this.cancelAlgo(String(id));
			} catch (error) {
				failures.push(`${String(id)}: ${(error as Error).message}`);
			}
		}
		if (failures.length) {
			throw new WeexError(
				'CANCEL_FAILED',
				failures.join('; '),
				'cancelProtectOrders'
			);
		}
	}

	async order(symbol: string, orderId: string): Promise<OrderState> {
		const data = await this.request<Record<string, string>>(
			'GET',
			'/capi/v3/order',
			{
				query: { symbol, orderId }
			}
		);
		return {
			status: String(data.status ?? 'NEW').toUpperCase(),
			executedQty: Number(data.executedQty ?? 0),
			avgPrice: Number(data.avgPrice ?? 0),
			clientId: String(data.clientOrderId ?? '')
		};
	}

	async findOrder(symbol: string, clientOrderId: string) {
		const query = { symbol, limit: 100 };
		for (const path of ['/capi/v3/openOrders', '/capi/v3/order/history']) {
			const orders = await this.request<Record<string, unknown>[]>(
				'GET',
				path,
				{ query }
			);
			const found = list(orders, path).find(
				item => item.clientOrderId === clientOrderId
			);
			if (found) return String(found.orderId);
		}
		return this.findFired(query, clientOrderId);
	}

	/** Stops and takes that have fired are kept in a history of their own */
	private async findFired(
		query: { symbol: string; limit: number },
		clientOrderId: string
	) {
		const path = '/capi/v3/allAlgoOrders';
		const history = await this.request<{
			orders?: Record<string, unknown>[];
		} | null>('GET', path, { query }).catch((error: Error) => {
			this.logger.warn(`${path}: ${error.message}`);
			return null;
		});
		const fired = history?.orders?.find(
			item => item.clientAlgoId === clientOrderId
		);
		return fired ? String(fired.algoId) : null;
	}

	/** WEEX gives at most 7 days and 100 rows at once, newest first */
	async fills(symbol: string, since: number): Promise<Fill[]> {
		const rows = new Map<string, Record<string, unknown>>();
		let endTime = Date.now();
		for (let page = 0; page < MAX_FILL_PAGES && endTime >= since; page++) {
			const startTime = Math.max(since, endTime - FILLS_RANGE_MS);
			const data = await this.request<Record<string, unknown>[]>(
				'GET',
				'/capi/v3/userTrades',
				{ query: { symbol, startTime, endTime, limit: FILLS_LIMIT } }
			);
			const trades = list(data, 'userTrades');
			const known = rows.size;
			for (const row of trades) {
				rows.set(String(row.id ?? JSON.stringify(row)), row);
			}
			const oldest = Math.min(...trades.map(row => Number(row.time)));
			endTime =
				trades.length >= FILLS_LIMIT && rows.size > known
					? oldest
					: startTime - 1;
		}
		return [...rows.values()].map(row => ({
			orderId: String(row.orderId ?? ''),
			side: String(row.side ?? '').toUpperCase(),
			positionSide: String(row.positionSide ?? '').toUpperCase(),
			price: Number(row.price ?? 0),
			qty: Number(row.qty ?? 0),
			commission: Math.abs(Number(row.commission ?? 0)),
			time: Number(row.time ?? 0)
		}));
	}

	async positions(): Promise<LivePosition[]> {
		const data = await this.request<Record<string, string>[]>(
			'GET',
			'/capi/v3/account/position/allPosition'
		);
		const rows = list(data, 'allPosition').filter(row => Number(row.size) > 0);
		// In the separated mode WEEX has several positions for one coin and side
		const key = (row: Record<string, string>) => row.symbol + row.side;
		return [...new Set(rows.map(key))].map(name => {
			const same = rows.filter(row => key(row) === name);
			const sum = (field: string) =>
				Decimal.sum(...same.map(row => Number(row[field]) || 0)).toNumber();
			const size = sum('size');
			return {
				symbol: String(same[0]!.symbol),
				side: same[0]!.side as Side,
				size,
				entryPrice: Math.abs(sum('openValue') / size)
			};
		});
	}

	async position(symbol: string, side: Side) {
		const found = (await this.positions()).find(
			item => item.symbol === symbol && item.side === side
		);
		return found ?? null;
	}

	closePosition(
		symbol: string,
		side: Side,
		qty: string,
		clientOrderId: string
	) {
		return this.placeOrder({
			symbol,
			side: closeSide(side),
			positionSide: side,
			type: 'MARKET',
			quantity: qty,
			reduceOnly: true,
			newClientOrderId: clientOrderId
		});
	}
}
