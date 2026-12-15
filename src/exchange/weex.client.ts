import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { Side } from '../parser/signal.types';
import {
	EntryOrder,
	ExchangeClient,
	ExchangePosition,
	Fill,
	OrderState,
	ProtectOrder,
	SymbolInfo
} from './exchange.types';
import { weexHeaders } from './weex.signer';

export class WeexError extends Error {
	constructor(
		readonly code: number | string,
		message: string,
		readonly path: string
	) {
		super(`WEEX ${path}: ${code} ${message}`);
	}
}

interface WeexSymbol {
	symbol: string;
	pricePrecision: number;
	quantityPrecision: number;
	minOrderSize: number;
	contractVal: number;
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

const STOP_TYPES = new Set(['STOP', 'STOP_MARKET']);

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

	private async request<T>(
		method: 'GET' | 'POST' | 'DELETE',
		path: string,
		options: { query?: Query; body?: object; auth?: boolean } = {}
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
			signal: AbortSignal.timeout(10000)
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
				path
			);
		}
		return data as T;
	}

	private checkOrder(
		result: WeexOrderResult | WeexOrderResult[],
		path: string
	) {
		const item = Array.isArray(result) ? result[0] : result;
		if (!item || item.success === false) {
			throw new WeexError(
				item?.errorCode ?? 'UNKNOWN',
				item?.errorMessage ?? 'order rejected',
				path
			);
		}
		return String(item.orderId);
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
			if (!Array.isArray(apiSymbols))
				throw new WeexError(
					'BAD_RESPONSE',
					'apiTradingSymbols is not a list',
					'apiTradingSymbols'
				);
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

	async availableUsdt() {
		const data = await this.request<
			{ asset: string; availableBalance: string }[]
		>('GET', '/capi/v3/account/balance');
		return Number(
			data.find(item => item.asset === 'USDT')?.availableBalance ?? 0
		);
	}

	async setLeverage(symbol: string, leverage: number) {
		let marginError: Error | null = null;
		try {
			await this.request('POST', '/capi/v3/account/marginType', {
				body: { symbol, marginType: 'ISOLATED' }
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
				}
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

	async placeEntry(order: EntryOrder) {
		const body: Record<string, string> = {
			symbol: order.symbol,
			side: openSide(order.side),
			positionSide: order.side,
			type: order.type,
			quantity: order.qty,
			newClientOrderId: order.clientOrderId,
			slTriggerPrice: order.stopPrice,
			SlWorkingType: 'MARK_PRICE'
		};
		if (order.type === 'LIMIT') {
			body.price = order.price!;
			body.timeInForce = 'GTC';
		}
		const result = await this.request<WeexOrderResult>(
			'POST',
			'/capi/v3/order',
			{ body }
		);
		return this.checkOrder(result, 'order');
	}

	private async placeTpSl(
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
		const result = await this.request<WeexOrderResult[]>(
			'POST',
			'/capi/v3/placeTpSlOrder',
			{
				body
			}
		);
		return this.checkOrder(result, 'placeTpSlOrder');
	}

	placeTakeProfit(order: ProtectOrder) {
		return this.placeTpSl('TAKE_PROFIT', order);
	}

	placeStopLoss(order: ProtectOrder) {
		return this.placeTpSl('STOP_LOSS', order);
	}

	private async openAlgoOrders(symbol: string) {
		return this.request<Record<string, unknown>[]>(
			'GET',
			'/capi/v3/openAlgoOrders',
			{
				query: { symbol, limit: 100 }
			}
		);
	}

	async findStopLoss(symbol: string, side: Side) {
		const orders = await this.openAlgoOrders(symbol);
		const stops = (Array.isArray(orders) ? orders : []).filter(
			item =>
				STOP_TYPES.has(String(item.orderType).toUpperCase()) &&
				(!item.positionSide || item.positionSide === side) &&
				(item.algoId ?? item.orderId) != null
		);
		const stop =
			stops.find(item =>
				/-s-[0-9a-z]+$/i.test(String(item.clientAlgoId ?? ''))
			) ?? stops[0];
		return stop ? String(stop.algoId ?? stop.orderId) : null;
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
				}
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
		for (const item of Array.isArray(orders) ? orders : []) {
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
			avgPrice: Number(data.avgPrice ?? 0)
		};
	}

	async fills(symbol: string, since: number): Promise<Fill[]> {
		const data = await this.request<Record<string, unknown>[]>(
			'GET',
			'/capi/v3/userTrades',
			{ query: { symbol, startTime: since, endTime: Date.now(), limit: 100 } }
		);
		return (Array.isArray(data) ? data : []).map(row => ({
			orderId: String(row.orderId ?? ''),
			side: String(row.side ?? '').toUpperCase(),
			positionSide: String(row.positionSide ?? '').toUpperCase(),
			price: Number(row.price ?? 0),
			qty: Number(row.qty ?? 0),
			commission: Math.abs(Number(row.commission ?? 0)),
			time: Number(row.time ?? 0)
		}));
	}

	async position(symbol: string, side: Side): Promise<ExchangePosition | null> {
		const data = await this.request<Record<string, string>[]>(
			'GET',
			'/capi/v3/account/position/allPosition'
		);
		const item = (Array.isArray(data) ? data : []).find(
			row => row.symbol === symbol && row.side === side && Number(row.size) > 0
		);
		if (!item) return null;
		const size = Number(item.size);
		const entryPrice = Number(item.openValue) / size || 0;
		return { size, entryPrice };
	}

	async closePosition(
		symbol: string,
		side: Side,
		qty: string,
		clientOrderId: string
	) {
		const result = await this.request<WeexOrderResult>(
			'POST',
			'/capi/v3/order',
			{
				body: {
					symbol,
					side: closeSide(side),
					positionSide: side,
					type: 'MARKET',
					quantity: qty,
					reduceOnly: true,
					newClientOrderId: clientOrderId
				}
			}
		);
		return this.checkOrder(result, 'close');
	}
}
