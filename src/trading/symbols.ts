import type { ExchangeClient } from '../exchange/exchange.types';
import type { ParsedSignal } from '../parser/signal.types';

export interface Market {
	symbol: string;
	scale: number;
}

const PREFIXES: [string, number][] = [
	['1000', 1000],
	['1M', 1_000_000]
];

export function markets(coin: string): Market[] {
	const list: Market[] = [{ symbol: `${coin}USDT`, scale: 1 }];
	for (const [prefix, scale] of PREFIXES) {
		if (coin.startsWith(prefix) && coin.length > prefix.length) {
			list.push({
				symbol: `${coin.slice(prefix.length)}USDT`,
				scale: 1 / scale
			});
		} else {
			list.push({ symbol: `${prefix}${coin}USDT`, scale });
		}
	}
	return list;
}

export function sameCoin(a: string, b: string) {
	const other = markets(b).map(market => market.symbol);
	return markets(a).some(market => other.includes(market.symbol));
}

export function scaleOf(symbol: string, coin: string) {
	return markets(coin).find(market => market.symbol === symbol)?.scale ?? 1;
}

/** Rules of a coin we already hold, even if WEEX stopped new API orders on it */
export async function heldInfo(exchange: ExchangeClient, symbol: string) {
	const info =
		(await exchange.symbolInfo(symbol)) ??
		(await exchange.manualInfo?.(symbol));
	if (!info) throw new Error('symbol info is missing');
	return info;
}

export function scalePrice(price: number, scale: number) {
	return scale === 1 ? price : Number((price * scale).toPrecision(12));
}

export function scaleSignal(signal: ParsedSignal, scale: number): ParsedSignal {
	if (scale === 1) return signal;
	return {
		...signal,
		entry: signal.entry === null ? null : scalePrice(signal.entry, scale),
		stop: scalePrice(signal.stop, scale),
		targets: signal.targets.map(target => scalePrice(target, scale))
	};
}
