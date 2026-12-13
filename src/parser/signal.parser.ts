import { ParseResult, ParsedSignal, Side, UpdateAction } from './signal.types';

const L = 'A-ZА-ЯЁ0-9';
const word = (pattern: string) =>
	new RegExp(`(?<![${L}])(?:${pattern})(?![${L}])`, 'u');

const LONG = word('LONG|LONH|ЛОНГ|BUY|ПОКУПКА');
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
	'ПЕРЕНОСИМ|ПЕРЕНОШУ|ПЕРЕНОС|ПЕРЕДВИГАЕМ|ДВИГАЕМ|ДВИГАЮ|ПОДТЯГИВАЕМ|ПОДТЯГИВАЮ|СТАВЛЮ|СТАВИМ|ПЕРЕСТАВЛЯЮ|MOVE|MOVING'
);
const NOISE = word(
	'ПЛЕЧО|LEVERAGE|РИСК|RISK|РМ|ОБЪЁМ|ОБЪЕМ|VOLUME|ДЕПО[А-ЯЁ]*'
);
const FULL = word('ПОЛНОСТЬЮ|ВСЁ|ВСЕ|FULL|FULLY');
const PARTIAL = /\d+\s*%|(?<![А-ЯЁ])ЧАСТ|(?<![А-ЯЁ])ФИКС/u;
const ADVICE =
	/(?<![А-ЯЁ])(?:МОЖНО|РЕКОМЕНД|СОВЕТУЮ|Я БЫ|ПОКА НЕ|НЕ СТАВЛЮ|НЕ ДВИГАЮ|НЕ ЗАКРЫВАЮ)/u;
const BREAKEVEN_PHRASE =
	/(?:СТОП|SL)[^\n]{0,20}(?<![А-ЯЁ])(?:БУ|Б\/У|БЕЗУБЫТ)|(?<![А-ЯЁ])(?:В|НА)\s+(?:БУ|Б\/У|БЕЗУБЫТОК)(?![А-ЯЁ])/u;
const PART_FIX =
	/(?<![А-ЯЁ])ФИКС|(?<![А-ЯЁ])(?:ЗАКРЫЛ|ЗАКРЫВАЮ|ЗАКРЫВАЕМ)\S*\s+\d{1,2}\s*%/u;
const CANCEL_LIMIT =
	/(?<![А-ЯЁ])(?:ОТМЕН|СНИМА|СНЯЛ|УБИРА|УБРАЛ)[А-ЯЁ]*\s+ЛИМИТ|(?<![А-ЯЁ])ЛИМИТ[А-ЯЁ]*\s+(?:ОТМЕН|СНИМА|СНЯЛ|УБИРА|УБРАЛ)/u;
const PERCENT = /(\d{1,2})\s*%/u;
const TAKE_ORDINALS: [RegExp, number][] = [
	[/(?<![А-ЯЁ])ПЕРВ/u, 1],
	[/(?<![А-ЯЁ])ВТОР/u, 2],
	[/(?<![А-ЯЁ])ТРЕТ(?!Ь(?![А-ЯЁ])|ЬЮ\s+ЧАСТ)/u, 3],
	[/(?<![А-ЯЁ])ЧЕТВ[ЕЁ]РТ/u, 4]
];
const FRACTION_WORD = '(?<![А-ЯЁ])(?:ПОЛОВИН|ТРЕТЬ(?![А-ЯЁ])|ТРЕТЬЮ\\s+ЧАСТ)';
const FRACTION_FIX = new RegExp(
	`(?:ЗАКРЫ|ФИКС)[^\\n.!?]{0,20}?${FRACTION_WORD}|${FRACTION_WORD}[А-ЯЁ]*\\s+(?:ЗАКРЫ|ФИКС)`,
	'u'
);
const FRACTIONS: [RegExp, number][] = [
	[/(?<![А-ЯЁ])ПОЛОВИН/u, 50],
	[/(?<![А-ЯЁ])ТРЕТЬ/u, 33]
];
const TAKE_FIX =
	/(?<![А-ЯЁ])(?:ЗАКРЫЛ|ЗАКРЫЛИ|ЗАКРЫВАЮ|ЗАКРЫВАЕМ)\s+(?:ПЕРВ|ВТОР|ТРЕТ|ЧЕТВ)[А-ЯЁ]*\s+(?:ТЕЙК|ЦЕЛ|TP|ТП)/u;
const ALL_POSITIONS = /(?<![А-ЯЁ])(?:ПО\s+)?ВСЕМ\s+(?:ПОЗ|ПОЗИЦИЯМ|СДЕЛКАМ)/u;
const TARGET_LABEL = /(?:TP|ТП|ЦЕЛЬ|TARGET)\s*№?\s*\d*/gu;

const CYRILLIC_TO_LATIN: Record<string, string> = {
	А: 'A',
	В: 'B',
	Е: 'E',
	К: 'K',
	М: 'M',
	Н: 'H',
	О: 'O',
	Р: 'P',
	С: 'C',
	Т: 'T',
	Х: 'X',
	У: 'Y'
};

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

function fixMixedWords(text: string) {
	return text.replace(/[A-ZА-ЯЁ]+/gu, token =>
		/[A-Z]/.test(token) && /[А-ЯЁ]/u.test(token)
			? token.replace(/[А-ЯЁ]/gu, char => CYRILLIC_TO_LATIN[char] ?? char)
			: token
	);
}

export function normalize(text: string) {
	return fixMixedWords(text.toUpperCase())
		.replace(/(\d),(\d)/g, '$1.$2')
		.replace(/(?<![\d.])0\.\s+(?=\d)/g, '0.')
		.replace(/[–—−]/g, '-')
		.replace(/\$/g, '')
		.replace(/ /g, ' ')
		.toUpperCase();
}

function numbers(line: string) {
	const cleaned = line
		.replace(/(?:TP|ТП|ЦЕЛЬ|TARGET)\s*№?\s*\d+/gu, ' ')
		.replace(/(?:^|\s)\d+\s*[).:]\s/gu, ' ')
		.replace(/\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*%/g, ' ')
		.replace(/\d+(?:\.\d+)?\s*%/g, ' ')
		.replace(/(?<![A-ZА-ЯЁ])[XХ]\s*\d+|\d+\s*[XХ](?![A-ZА-ЯЁ])/gu, ' ');
	return (cleaned.match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter(n => n > 0);
}

function findSymbol(text: string) {
	const patterns = [
		/#([A-Z0-9]{2,20}?)(?:\/?USDT)?(?![A-Z0-9])/,
		/(?<![A-Z0-9])([A-Z0-9]{2,20}?)\s*\/\s*USDT/,
		/(?<![A-Z0-9])([A-Z0-9]{1,20}?)USDT(?:\.P)?(?![A-Z0-9])/,
		/\$([A-Z0-9]{2,20})(?![A-Z0-9])/
	];
	for (const pattern of patterns) {
		const match = text.match(pattern);
		if (
			match?.[1] &&
			!STOP_WORDS.has(match[1]) &&
			(/[A-Z]/.test(match[1]) || pattern === patterns[2])
		) {
			return match[1];
		}
	}
	const sideLine = text
		.split('\n')
		.find(line => LONG.test(line) || SHORT.test(line));
	if (sideLine) {
		const tokens =
			sideLine.match(/(?<![A-Z0-9])(?=\d*[A-Z])[A-Z0-9]{2,20}(?![A-Z0-9])/g) ??
			[];
		const token = tokens.find(item => !STOP_WORDS.has(item));
		if (token) return token;
	}
	for (const line of text.split('\n')) {
		const lead = line
			.trim()
			.match(/^((?=\d*[A-Z])[A-Z0-9]{2,20})(?=$|[\s:,.!-])/);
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
			if (/[A-ZА-ЯЁ]/u.test(line.replace(TARGET_LABEL, ' '))) {
				inTargets = false;
				continue;
			}
			const values = numbers(line);
			if (values.length) {
				targets.push(...values);
			} else if (line.trim()) {
				inTargets = false;
			}
		}
	}

	if (stop === null) return { kind: 'none', reason: 'no stop' };
	const stopPrice = stop;
	const validTargets = targets.filter(target =>
		side === 'LONG' ? target > stopPrice : target < stopPrice
	);
	if (!validTargets.length) return { kind: 'none', reason: 'no targets' };

	const signal: ParsedSignal = {
		kind: 'signal',
		symbol,
		side,
		entry,
		stop,
		targets: [...new Set(validTargets)]
	};
	return signal;
}

function stopPrice(text: string) {
	for (const pattern of [STOP, MOVE]) {
		const match = pattern.exec(text);
		if (!match) continue;
		const value = numbers(
			text.slice(match.index + match[0].length).replace(STOP, ' ')
		)[0];
		if (value !== undefined) return value;
	}
	return numbers(
		text.replace(/(?:ТЕЙК|TAKE)[А-ЯЁA-Z]*\s*№?\s*\d+/gu, ' ').replace(STOP, ' ')
	)[0];
}

function parseUpdate(text: string): ParseResult | null {
	let action: UpdateAction | null = null;
	let price: number | null = null;

	if (ADVICE.test(text)) return null;
	const partClose =
		PARTIAL.test(text) || TAKE_FIX.test(text) || FRACTION_FIX.test(text);
	const isClose = CLOSE.test(text) && (FULL.test(text) || !partClose);

	if (isClose) {
		action = 'CLOSE';
	} else if (
		BREAKEVEN_PHRASE.test(text) ||
		(STOP.test(text) && BREAKEVEN.test(text))
	) {
		action = 'BREAKEVEN';
	} else if (STOP.test(text) && MOVE.test(text)) {
		const value = stopPrice(text);
		if (value !== undefined) {
			action = 'MOVE_STOP';
			price = value;
		}
	}
	const partial =
		!isClose &&
		(PART_FIX.test(text) || TAKE_FIX.test(text) || FRACTION_FIX.test(text));
	if (!action && partial && text.length <= 150) action = 'PARTIAL';
	if (!action && CANCEL_LIMIT.test(text) && text.length <= 200) {
		action = 'CANCEL_ENTRY';
	}
	if (!action) return null;
	const fraction = FRACTION_FIX.test(text)
		? (FRACTIONS.find(([pattern]) => pattern.test(text))?.[1] ?? null)
		: null;
	const percent = partial
		? Number(PERCENT.exec(text)?.[1] ?? 0) || fraction
		: null;
	const take = partial
		? (TAKE_ORDINALS.find(([pattern]) => pattern.test(text))?.[1] ?? null)
		: null;
	return {
		kind: 'update',
		action,
		symbol: findSymbol(text),
		price,
		all: ALL_POSITIONS.test(text),
		partial,
		percent,
		take
	};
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
