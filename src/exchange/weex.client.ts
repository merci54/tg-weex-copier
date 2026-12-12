import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { Side } from '../parser/signal.types';
import {
	EntryOrder,
	ExchangeClient,
	ExchangePosition,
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

const openSide = (side: Side) => (side === 'LONG' ? 'BUY' : 'SELL');
const closeSide = (side: Side) => (side === 'LONG' ? 'SELL' : 'BUY');

@Injectable()
export class WeexClient implements ExchangeClient {
	readonly name = 'weex';
	private readonly logger = new Logger(WeexClient.name);
	private symbols = new Map<string, SymbolInfo>();
	private symbolsLoadedAt = 0;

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
			data = text ? JSON.parse(text) : null;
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

	async symbolInfo(symbol: string) {
		if (!this.symbols.size || Date.now() - this.symbolsLoadedAt > 3600_000) {
			const data = await this.request<{ symbols: WeexSymbol[] }>(
				'GET',
				'/capi/v3/market/exchangeInfo',
				{ auth: false }
			);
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
			this.symbolsLoadedAt = Date.now();
		}
		return this.symbols.get(symbol) ?? null;
	}

	async lastPrice(symbol: string) {
		const data = await this.request<{ lastPrice: string }[]>(
			'GET',
			'/capi/v3/market/ticker/24hr',
			{ query: { symbol }, auth: false }
		);
		const price = Number(data[0]?.lastPrice);
		if (!price)
			throw new WeexError('NO_PRICE', `no price for ${symbol}`, 'ticker');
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
		try {
			await this.request('POST', '/capi/v3/account/marginType', {
				body: { symbol, marginType: 'ISOLATED' }
			});
		} catch (error) {
			this.logger.warn(`marginType: ${(error as Error).message}`);
		}
		await this.request('POST', '/capi/v3/account/leverage', {
			body: {
				symbol,
				marginType: 'ISOLATED',
				isolatedLongLeverage: String(leverage),
				isolatedShortLeverage: String(leverage)
			}
		});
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
		const list = Array.isArray(orders) ? orders : [];
		const stop = list.find(item => {
			const text = JSON.stringify(item).toUpperCase();
			const sameSide = !item.positionSide || item.positionSide === side;
			return (
				sameSide &&
				(text.includes('STOP_LOSS') || Number(item.slTriggerPrice) > 0)
			);
		});
		return stop ? String(stop.algoId ?? stop.orderId) : null;
	}

	async moveStop(orderId: string, triggerPrice: string) {
		const result = await this.request<WeexOrderResult>(
			'POST',
			'/capi/v3/modifyTpSlOrder',
			{
				body: {
					orderId: Number(orderId),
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
		await this.request('DELETE', '/capi/v3/order', {
			query: { symbol, orderId }
		});
	}

	async cancelAlgo(orderId: string) {
		await this.request('DELETE', '/capi/v3/algoOrder', {
			query: { orderId }
		});
	}

	async cancelProtectOrders(symbol: string, side: Side) {
		const orders = await this.openAlgoOrders(symbol);
		for (const item of Array.isArray(orders) ? orders : []) {
			if (item.positionSide && item.positionSide !== side) continue;
			const id = item.algoId ?? item.orderId;
			if (!id) continue;
			try {
				await this.request('DELETE', '/capi/v3/algoOrder', {
					query: { orderId: String(id) }
				});
			} catch (error) {
				this.logger.warn(`cancel algo ${id}: ${(error as Error).message}`);
			}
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
