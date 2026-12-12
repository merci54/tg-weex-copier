import { ParseResult, ParsedSignal, Side, UpdateAction } from './signal.types';

const L = 'A-ZА-ЯЁ0-9';
const word = (pattern: string) =>
	new RegExp(`(?<![${L}])(?:${pattern})(?![${L}])`, 'u');

const LONG = word('LONG|ЛОНГ|BUY|ПОКУПКА');
const SHORT = word('SHORT|ШОРТ|SELL|ПРОДАЖА');
const ENTRY = word(
	'ВХОД|ВХОДИМ|ENTRY|ТВХ|ТОЧКА ВХОДА|ЗОНА ВХОДА|OPEN|ОТКРЫТИЕ'
);
const MARKET = word('РЫНОК|РЫНКУ|РЫНОЧНЫЙ|MARKET|CMP|ТЕКУЩИЕ|ТЕКУЩЕЙ');
const STOP = word('СТОП|STOP|SL|СТОП-ЛОСС|STOP-LOSS|STOPLOSS|СЛ');
const TARGET = word(
	'ЦЕЛЬ|ЦЕЛИ|ТЕЙК|ТЕЙКИ|ТЕЙКОВ|TAKE|TAKES|TAKE-PROFIT|TP\\d*|ТП\\d*|TARGET|TARGETS'
);
const BREAKEVEN = word(
	'БУ|Б/У|БЕЗУБЫТОК|БЕЗУБЫТКА|BREAKEVEN|BREAK EVEN|B/E|BE'
);
const CLOSE = word(
	'ЗАКРЫВАЕМ|ЗАКРЫВАЮ|ЗАКРЫТЬ|ЗАКРЫЛ|ЗАКРЫЛИ|ЗАКРЫТА|CLOSE|CLOSED|CLOSING|ВЫХОДИМ'
);
const MOVE = word(
	'ПЕРЕНОСИМ|ПЕРЕНОС|ПЕРЕДВИГАЕМ|ДВИГАЕМ|ПОДТЯГИВАЕМ|MOVE|MOVING'
);
const NOISE = word('ПЛЕЧО|LEVERAGE|РИСК|RISK|ОБЪЁМ|ОБЪЕМ|VOLUME|ДЕПО|ДЕПОЗИТ');

const STOP_WORDS = new Set([
	'LONG',
	'SHORT',
	'BUY',
	'SELL',
	'USDT',
	'USD',
	'PERP',
	'ENTRY',
	'STOP',
	'SL',
	'TP',
	'TAKE',
	'TARGET',
	'TARGETS',
	'MARKET',
	'CMP',
	'CROSS',
	'ISOLATED',
	'SIGNAL',
	'FUTURES',
	'BYBIT',
	'BINANCE',
	'WEEX',
	'OKX',
	'BINGX',
	'BE',
	'NEW',
	'VIP'
]);

export function normalize(text: string) {
	return text
		.replace(/(\d),(\d)/g, '$1.$2')
		.replace(/[–—−]/g, '-')
		.replace(/\$/g, '')
		.replace(/ /g, ' ')
		.toUpperCase();
}

function numbers(line: string) {
	const cleaned = line
		.replace(/(?:TP|ТП|ЦЕЛЬ|TARGET)\s*№?\s*\d+/gu, ' ')
		.replace(/(?:^|\s)\d+\s*[).:]\s/gu, ' ')
		.replace(/\d+(?:\.\d+)?\s*%/g, ' ')
		.replace(/[XХ]\s*\d+|\d+\s*[XХ](?![A-ZА-Я])/gu, ' ');
	return (cleaned.match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter(n => n > 0);
}

function findSymbol(text: string) {
	const patterns = [
		/#([A-Z0-9]{2,20}?)(?:\/?USDT)?(?![A-Z0-9])/,
		/(?<![A-Z0-9])([A-Z0-9]{2,20}?)\s*\/\s*USDT/,
		/(?<![A-Z0-9])([A-Z0-9]{2,20}?)USDT(?:\.P)?(?![A-Z0-9])/,
		/\$([A-Z0-9]{2,20})(?![A-Z0-9])/
	];
	for (const pattern of patterns) {
		const match = text.match(pattern);
		if (match?.[1] && !STOP_WORDS.has(match[1]) && /[A-Z]/.test(match[1])) {
			return match[1];
		}
	}
	const sideLine = text
		.split('\n')
		.find(line => LONG.test(line) || SHORT.test(line));
	if (sideLine) {
		const tokens =
			sideLine.match(/(?<![A-Z0-9])[A-Z][A-Z0-9]{1,19}(?![A-Z0-9])/g) ?? [];
		const token = tokens.find(item => !STOP_WORDS.has(item));
		if (token) return token;
	}
	for (const line of text.split('\n')) {
		const lead = line.trim().match(/^([A-Z][A-Z0-9]{1,19})(?=$|[\s:,.!-])/);
		if (lead?.[1] && !STOP_WORDS.has(lead[1])) return lead[1];
	}
	return null;
}

function findSide(text: string): Side | null | 'BOTH' {
	const isLong = LONG.test(text);
	const isShort = SHORT.test(text);
	if (isLong && isShort) return 'BOTH';
	if (isLong) return 'LONG';
	if (isShort) return 'SHORT';
	return null;
}

function parseSignal(text: string, lines: string[]): ParseResult {
	const side = findSide(text);
	if (side === 'BOTH')
		return { kind: 'none', reason: 'both LONG and SHORT in text' };
	if (!side) return { kind: 'none', reason: 'no side' };

	const symbol = findSymbol(text);
	if (!symbol) return { kind: 'none', reason: 'no symbol' };

	let entry: number | null = null;
	let stop: number | null = null;
	const targets: number[] = [];
	let inTargets = false;

	for (const line of lines) {
		if (NOISE.test(line)) {
			inTargets = false;
			continue;
		}
		if (STOP.test(line) && !TARGET.test(line)) {
			inTargets = false;
			const value = numbers(line.replace(STOP, ' '))[0];
			if (value !== undefined && stop === null) stop = value;
			continue;
		}
		if (TARGET.test(line)) {
			inTargets = true;
			targets.push(...numbers(line));
			continue;
		}
		if (ENTRY.test(line)) {
			inTargets = false;
			if (MARKET.test(line)) continue;
			const values = numbers(line);
			if (values.length >= 2) {
				entry = (values[0]! + values[1]!) / 2;
			} else if (values.length === 1) {
				entry = values[0]!;
			}
			continue;
		}
		if (inTargets) {
			const values = numbers(line);
			if (values.length) {
				targets.push(...values);
			} else if (line.trim()) {
				inTargets = false;
			}
		}
	}

	if (stop === null) return { kind: 'none', reason: 'no stop' };
	if (!targets.length) return { kind: 'none', reason: 'no targets' };

	const signal: ParsedSignal = {
		kind: 'signal',
		symbol,
		side,
		entry,
		stop,
		targets: [...new Set(targets)]
	};
	return signal;
}

function parseUpdate(text: string): ParseResult | null {
	let action: UpdateAction | null = null;
	let price: number | null = null;

	if (STOP.test(text) && BREAKEVEN.test(text)) {
		action = 'BREAKEVEN';
	} else if (/В\s+(?:БУ|Б\/У|БЕЗУБЫТОК)/u.test(text)) {
		action = 'BREAKEVEN';
	} else if (CLOSE.test(text)) {
		action = 'CLOSE';
	} else if (STOP.test(text) && MOVE.test(text)) {
		const value = numbers(text.replace(STOP, ' '))[0];
		if (value !== undefined) {
			action = 'MOVE_STOP';
			price = value;
		}
	}
	if (!action) return null;
	return { kind: 'update', action, symbol: findSymbol(text), price };
}

export function parseMessage(raw: string): ParseResult {
	if (!raw || !raw.trim()) return { kind: 'none', reason: 'empty' };
	const text = normalize(raw);
	const lines = text.split('\n').map(line => line.trim());

	const hasSide = findSide(text) !== null;
	const hasStopNumber = lines.some(
		line => STOP.test(line) && numbers(line.replace(STOP, ' ')).length > 0
	);
	if (hasSide && hasStopNumber) {
		return parseSignal(text, lines);
	}
	return parseUpdate(text) ?? { kind: 'none', reason: 'not a signal' };
}
