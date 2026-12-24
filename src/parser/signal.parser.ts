import { ParseResult, ParsedSignal, ParsedUpdate, Side } from './signal.types';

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
	'ЗАКРЫВАЕМ(?:СЯ)?|ЗАКРЫВАЮ(?:СЬ)?|ЗАКРЫВАЙТЕ|ДАВАЙТЕ\\s+(?:[А-ЯЁ]+\\s+)?ЗАКРОЕМ|ЗАКРЫТЬ|ЗАКРЫЛ|ЗАКРЫТА|КРОЮ|CLOSE|CLOSED|CLOSING|ВЫХОДИМ|ВЫХОЖУ|ВЫШЕЛ\\s+ПО\\s+РЫНКУ'
);
const WE_CLOSED = word('ЗАКРЫЛИ');
const MOVE =
	/(?<![A-ZА-ЯЁ])(?:ПЕРЕ(?:НОС|НОШ|Н[ЕЁ]С|ДВИ|СТАВ)|ПОДВИ|СДВИ|ДВИ[ГН]|СМЕЩ|СМЕШ|СМЕСТ|ПОДТЯ|ПОСТАВ|СТАВ|ПОДН[ИЯ]|ОПУС[КТ]|MOVE|MOVING)/u;
const NOISE = word(
	'ПЛЕЧО|LEVERAGE|РИСК|RISK|РМ|ОБЪЁМ|ОБЪЕМ|VOLUME|ДЕПО[А-ЯЁ]*'
);
const PRICE = '\\d+(?:\\.\\d+)?';
const TAKE_REF =
	/(?<![A-ZА-ЯЁ])(?:ТЕЙК|TAKE|ЦЕЛ|TP|ТП)[А-ЯЁA-Z]*\s*№?\s*\d{1,2}(?![\d.])|\d+(?:\.\d+)?\s*-?[А-ЯЁ]{0,2}\s*(?:РАЗ|ТЕЙК|ЦЕЛ|TP|ТП)[А-ЯЁA-Z]*/gu;
const STOP_TARGET =
	/(?<![A-ZА-ЯЁ])(?:НА|В|ДО|К)\s+(\d+(?:\.\d+)?)(?!\d|\.\d)(?!\s*-?[А-ЯЁ]{0,2}\s*(?:РАЗ|ТЕЙК|ЦЕЛ|TP|ТП))/u;
const STOP_AT =
	/^(?:НОВЫЙ\s+)?СТОП\s*(?:НА|:)?\s*\d+(?:\.\d+)?(?!\d|\.\d|\s*(?:%|[А-ЯЁ]))/mu;
const WEEX_PRICE = [
	`(?:ВИКС|WEEX)[^\\S\\n]*(?:ЭТО|НА|ПО|[-:=])?[^\\S\\n]*(${PRICE})`,
	`(${PRICE})[^\\S\\n]*(?:НА[^\\S\\n]+)?(?:ВИКС|WEEX)`
].map(pattern => new RegExp(pattern, 'u'));
const BREAKEVEN_PHRASE = new RegExp(
	[
		'(?:СТОП|SL)[^\\n]{0,20}(?<![А-ЯЁ])(?:(?:БУ|Б\\/У)(?![А-ЯЁ])|БЕЗУБЫТ)',
		'СТОП[^\\n]{0,20}\\sНА\\s+(?:ТВХ|ТОЧКУ\\s+ВХОДА|ВХОД)(?![А-ЯЁ]|\\s*\\d)',
		'(?<![А-ЯЁ])(?:В|НА)\\s+(?:БУ|Б\\/У|БЕЗУБЫТОК)(?![А-ЯЁ])',
		'^[^\\p{L}\\d]*(?:БУ|Б\\/У)[^\\p{L}\\d]*$'
	].join('|'),
	'mu'
);
const CANCEL = '(?:ОТМЕН|СНИМА|СНЯЛ|УБИРА|УБРАЛ(?!И)|УДАЛ)[А-ЯЁ]*';
const CANCEL_LIMIT = new RegExp(
	[
		`(?<![А-ЯЁ])${CANCEL}\\s+(?:ЛИМИТ|ВХОД(?![А-ЯЁ]))`,
		`(?<![А-ЯЁ])ЛИМИТ[А-ЯЁ]*\\s+${CANCEL}`,
		'^[^\\p{L}\\d]*ОТМЕН(?:А|ЯЮ|ЯЕМ|ИЛ)[^\\p{L}\\d]*$'
	].join('|'),
	'mu'
);

/** The longest real command has 151 characters, longer posts tell stories */
const MAX_COMMAND = 200;
const SENTENCE_END = /(?<=[.!?…]|\p{Extended_Pictographic}\uFE0F?)\s+|\n/u;
const PERIOD = '(?:ДЕНЬ|НЕДЕЛЮ|МЕСЯЦ|ГОД|СВЕЧУ|Г[ЭЕ]П)(?![А-ЯЁ])';
const DONE =
	'(?<![А-ЯЁ])(?:ПЕРЕН[ЕЁ]С|ПЕРЕНОШУ|ПЕРЕСТАВИЛ|ПОСТАВИЛ|СТАВЛЮ|ДВИГАЮ|СДВИНУЛ|ПОДВИНУЛ|ЗАКРЫЛ)(?![А-ЯЁ])';
/** Questions, advice, refusals, plans and stories */
const NOT_NOW = new RegExp(
	[
		'\\?',
		'(?<![А-ЯЁ])(?:МОЖНО|РЕКОМЕНД|СОВЕТУЮ|НАДЕЮСЬ|Я БЫ)',
		'(?<![А-ЯЁ])НЕ\\s+(?:СТАВ|ДВИГ|СДВИГ|ПЕРЕ|ЗАКРЫВА|ФИКСИР|ТРОГА|СПЕШ|БУД)',
		'Л\\s+БЫ(?![А-ЯЁ])',
		'(?:БУ|Б\\/У|БЕЗУБЫТОК)\\s+РАНО',
		'(?<![А-ЯЁ])НЕ\\s+В\\s+(?:БУ|Б\\/У|БЕЗУБЫТОК)',
		'^[^А-ЯЁ]*(?:ЕСЛИ|КОГДА|КАК|КТО|ВЧЕРА)(?![А-ЯЁ])',
		'(?<![А-ЯЁ])ЗАКРО(?:ЕМ|Ю)\\s+ЕСЛИ(?![А-ЯЁ])',
		'(?<![А-ЯЁ])ПО\\s+СТОПУ(?![А-ЯЁ])',
		`(?<![А-ЯЁ])(?:${PERIOD}\\s+ЗАКРЫ|ЗАКРЫ[А-ЯЁ]*\\s+${PERIOD})`,
		`^[^А-ЯЁ]*ПОСЛЕ\\s+(?:ПЕРВ|ВТОР|ТРЕТ|ФИКС|ТЕЙК|ЦЕЛ|ТП|TP|ВЗЯТ)(?!.*${DONE})`
	].join('|'),
	'u'
);
const NEGATED =
	/(?<![А-ЯЁ])НЕ\s+(?:ЗАКРЫ|УСПЕ|ФИКС)|(?<![А-ЯЁ])(?:ЗАКРЫ(?:ВА)?ТЬ|ФИКСИРОВАТЬ)\s+НЕ(?![А-ЯЁ])/u;

const GAP = '[^\\S\\n]+';
const CUT =
	'(?<![А-ЯЁ])(?:(?:ЗА|ПРИ)КРЫ(?:ЛИ?|ВАЮ|ВАЕМ|ВАЙТЕ)|ПРИКРОЮ|КРОЮ|КРОЕМ)(?![А-ЯЁ])';
const FIX = '(?<![А-ЯЁ])(?<!ПОСЛЕ\\s+(?:[А-ЯЁ]+\\s+)?)(?:ЗА)?ФИКС';
const PIECE = '(?<![А-ЯЁ])ЧАСТ(?:Ь|И|ЬЮ|ИЧН[А-ЯЁ]*)(?![А-ЯЁ])';
const BY_HAND = `(?:РУКАМИ|ПО${GAP}РЫНКУ|НА${GAP}ТЕКУЩИХ|ПО${GAP}ТЕКУЩИМ)`;
const FILLER = `(?:${GAP}(?:ЕЩ[ЕЁ]|СЕЙЧАС|ТУТ|УЖЕ|${BY_HAND}))*`;

const SIGN = '\\s*(?:%|ПРОЦЕНТ[А-ЯЁ]*(?![А-ЯЁ]))';
const PROFIT = '(?:ПРОФИТ|ПРИБЫЛ|PNL|ROI|(?:В\\s+)?ПЛЮС)[А-ЯЁA-Z]*';
const NET = 'ЧИСТ[А-ЯЁA-Z]*';
const RESULT = `(?:${NET}|${PROFIT})`;
/** "+3%", "5% чистого", "с профитом 3%" tell the result, not the part */
const RESULT_PERCENT = new RegExp(
	[
		`\\+\\s*${PRICE}${SIGN}`,
		// "50% прибыли" over a line with "3%" is a part, "5% чистого" never is
		`(?<![\\d.])${PRICE}${SIGN}\\s*(?:${NET}(?![А-ЯЁA-Z]|[^\\S\\n]*[-:~]?[^\\S\\n]*${PRICE}${SIGN})|${PROFIT}(?![А-ЯЁA-Z]|\\s*[-:~]?\\s*${PRICE}${SIGN}))`,
		`(?<!ФИКС[А-ЯЁ]*\\s+)(?<![А-ЯЁA-Z])${RESULT}\\s*[-:~]?\\s*${PRICE}${SIGN}`
	].join('|'),
	'gu'
);
const PERCENT = `(?<![\\d.])(\\d{1,2}(?:\\.\\d+)?)${SIGN}`;
const PERCENT_CUT = [
	`${CUT}${FILLER}(?:${GAP}НА)?[^\\p{L}\\d\\n.,]+${PERCENT}`,
	`${PERCENT}(?:${GAP}(?:ПОЗИЦИИ|ПОЗЫ|ОБЪ[ЕЁ]МА|${BY_HAND}))*${GAP}${CUT}`
].join('|');
const PARTS_MENTIONED = new RegExp(`${PERCENT_CUT}|${PIECE}|${FIX}`, 'u');
const PART_CUT = new RegExp(
	`${PERCENT_CUT}|${FIX}|${CUT}[^\\n.!?,]{0,15}${PIECE}|${PIECE}[^\\n.!?]{0,12}${CUT}`,
	'u'
);
/** "Закрыл 50% в плюс" can mean a part or the result, "5% чистого" cannot */
const PART_OR_RESULT = new RegExp(
	`${CUT}${FILLER}${GAP}(?:НА${GAP})?${PRICE}${SIGN}\\s*(?!ЧИСТ)${RESULT}`,
	'u'
);
/** The author says that they close, not that others can or did */
const I_CLOSE = word(
	'ЗАКРЫЛ(?!\\s+БЫ)|ЗАКРЫВАЮ(?:СЬ)?|ЗАКРЫВАЕМ(?:СЯ)?|КРОЮ|ВЫХОЖУ|ВЫХОДИМ'
);
const PERCENTS = [
	new RegExp(PERCENT, 'u'),
	/ПРОЦЕНТ[А-ЯЁ]*\s+(\d{1,2})(?![\d.])/u
];
/** "40%" alone under the command belongs to it */
const BARE_PERCENT = new RegExp(
	`\\n(?=[^\\p{L}\\d\\n]*${PERCENT}[^\\p{L}\\d\\n]*(?:\\n|$))`,
	'gu'
);
const OF_INITIAL = /(?<![А-ЯЁ])ОТ\s+(?:ИЗНАЧАЛЬН|ПЕРВОНАЧАЛЬН|НАЧАЛЬН|ИСХОДН)/u;

/** "Закрыл всё", "фиксирую остаток": nothing is left after it */
const WHOLE_CUT =
	/(?<![А-ЯЁ])(?:ЗАКРЫ|ЗАКРО|КРОЮ|(?:ЗА)?ФИКС)[А-ЯЁ]*\s+(?:ПОЛНОСТЬЮ|ВС[ЕЁЮ]|ВСЕЙ\s+ПОЗИЦИИ|ОСТАТОК|ОСТАВШ[А-ЯЁ]*|ВТОРУЮ\s+ПОЛОВИНУ|100\s*%)(?![А-ЯЁ])/u;
const FULL = word('ПОЛНОСТЬЮ|FULL|FULLY');

const TAKE_ORDINALS: [RegExp, number][] = [
	[/(?<![А-ЯЁ])ПЕРВ(?!ОНАЧАЛ)/u, 1],
	[/(?<![А-ЯЁ])ВТОР/u, 2],
	[/(?<![А-ЯЁ])ТРЕТ(?!Ь(?![А-ЯЁ])|ЬЮ\s+ЧАСТ)/u, 3],
	[/(?<![А-ЯЁ])ЧЕТВ[ЕЁ]РТ/u, 4]
];
const NTH = `(?:${TAKE_ORDINALS.map(([pattern]) => pattern.source).join('|')})[А-ЯЁ]*`;
const TAKE = '(?:ТЕЙК|ЦЕЛ|TP|ТП)[А-ЯЁ]*';
/** "ТП1" or "2й тейк", but not "2 тейка" */
const NUMBERED =
	'(?:(?:TP|ТП|ТЕЙК|ЦЕЛЬ)\\s*№?\\s*([1-9])|(?<![\\d.])([1-9])\\s*-?(?:Й|Я|Ю)?\\s*(?:TP|ТП|ТЕЙК|ЦЕЛЬ))(?![А-ЯЁ\\d.%])';
const NTH_TAKE = `(?:${NTH}(?:${GAP}${TAKE})?|${NUMBERED})`;
/** "У второй цели закрыл" tells where, not what */
const NOT_AT =
	'(?<!(?<![А-ЯЁ])(?:У|НА|К|С|ОТ|ДО|ПО|ПОД|НАД|ПОСЛЕ|ПЕРЕД|ВОЗЛЕ|ОКОЛО)\\s+)';
const TAKE_CUT = new RegExp(
	[
		`${CUT}${FILLER}${GAP}(?:${NTH}${GAP}И${GAP})?${NTH}(?:${GAP}(?:${TAKE}|${BY_HAND})|\\s*(?:$|[\\n.,!;]|\\p{Extended_Pictographic}))`,
		`(?:${CUT}|${FIX}[А-ЯЁ]*)${FILLER}${GAP}${NUMBERED}`,
		`${NOT_AT}${NTH_TAKE}(?:${GAP}${BY_HAND})*${GAP}${CUT}`,
		`^\\s*${NTH_TAKE}${GAP}РУКАМИ`
	].join('|'),
	'u'
);
/** Such a word next to a full close makes it doubtful */
const PART_HINT = new RegExp(`${PERCENT}|${NTH}${GAP}${TAKE}|${NUMBERED}`, 'u');
const NEW_PRICE =
	'\\s*(?:НА\\s+|[-:]\\s*)?(\\d+\\.\\d+|\\d{2,})(?!\\d|\\.\\d|\\s*%)';
/** A take the author adds or moves, nothing is sold by it */
const NEW_TAKE = new RegExp(
	`(?:${MOVE.source}|(?<![А-ЯЁ])ДОБАВ)[А-ЯЁ]*\\s+(?:[А-ЯЁ]+\\s+)?(?:ФИКС|ТЕЙК|ЦЕЛ)[А-ЯЁ]*(?:\\s+[1-9](?![\\d.]))?${NEW_PRICE}` +
		`|(?:ТЕЙК|ЦЕЛ)[А-ЯЁ]*\\s+(?:${MOVE.source}|(?<![А-ЯЁ])ДОБАВ)[А-ЯЁ]*${NEW_PRICE}`,
	'u'
);

const FRACTION =
	'(?:(?<![А-ЯЁ])(?:ПОЛОВИН|ТРЕТЬ(?![А-ЯЁ])|ТРЕТЬЮ\\s+ЧАСТ)|(?<![\\d./])[1-3]/[2-5](?![\\d./]))';
const FRACTION_CUT = new RegExp(
	`(?:ЗАКРЫ|ПРИКР|ФИКС)[^\\n.!?]{0,20}?${FRACTION}|${FRACTION}[А-ЯЁ]*\\s+(?:ЗАКРЫ|ПРИКР|ФИКС|ЗАБРАЛ)`,
	'u'
);
const TO_ALL = '(?<![А-ЯЁ])ВСЕМ\\s+(?:ПОЗ(?:АМ|ИЦИЯМ)|СДЕЛКАМ)(?![А-ЯЁ])';
const EVERY = '(?<![А-ЯЁ])ВСЕ\\s+(?:ПОЗ(?:Ы|ИЦИИ)|СДЕЛКИ)(?![А-ЯЁ])';
const ALL_POSITIONS = new RegExp(TO_ALL, 'u');
/** The word must stand next to "all trades", closing everything is no small thing */
const CLOSE_ALL = new RegExp(
	`ЗАКРЫ[А-ЯЁ]+\\s+(?:${EVERY}|ПО\\s+${TO_ALL})|(?:${EVERY}|${TO_ALL})\\s+ЗАКРЫ`,
	'u'
);
const TARGET_LABEL = /(?:TP|ТП|ЦЕЛЬ|TARGET)\s*№?\s*\d*/gu;
const RISK_REWARD =
	/(?:RR|R\/R|R:R|РР)\s*[=:]?\s*\d+(?:[.,]\d+)?\s*[:/]\s*\d+(?:[.,]\d+)?/gu;
const TIMEFRAME =
	/(?<![\d.A-ZА-ЯЁ])\d+\s?-?(?:MIN|МИН[А-ЯЁ]*|ЧАС(?!Т)[А-ЯЁ]*|M|H|D|W|М|Ч|Д)(?![A-ZА-ЯЁ0-9])/gu;
/** "4-х часовой" */
const HOURS = /(?<![\d.])\d+\s?-?(?:Х|ТИ|И)\s?-?(?:МИН|ЧАС(?!Т))[А-ЯЁ]*/gu;
const LIST_INDEX =
	/(?:^|(?<![A-ZА-ЯЁ])(?:ЦЕЛ[А-ЯЁ]*|ТЕЙК[А-ЯЁ]*|TAKES?|TARGETS?|TP|ТП)\s*:?\s*)\d{1,2}\s*[.:]\s|(?:^|\s)\d{1,2}\s*\)\s/gmu;
/** A line that starts like "Вход:" or "✅Цели:" belongs to a signal */
const SIGNAL_LINE =
	/^[^\p{L}\d]*(?:ВХОД|ENTRY|ТВХ|ТОЧКА ВХОДА|ЦЕЛ[ЬИ]|ТЕЙК|TAKE|TP|ТП|TARGET)/u;

type Part = 'entry' | 'stop' | 'target';
const PARTS: [Part, RegExp][] = [
	['entry', ENTRY],
	['stop', STOP],
	['target', TARGET]
];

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
		.replace(/\d\uFE0F?\u20E3/gu, ' ')
		.replace(/(\d),(\d)/g, '$1.$2')
		.replace(/(?<![\d.])0\.\s+(?=\d)/g, '0.')
		.replace(/[–—−]/g, '-')
		.replace(/\$/g, '')
		.replace(/ /g, ' ')
		.toUpperCase();
}

function numbers(line: string) {
	const cleaned = line
		.replace(RISK_REWARD, ' ')
		.replace(TIMEFRAME, ' ')
		.replace(/(?:TP|ТП|ЦЕЛЬ|TARGET)\s*№?\s*\d{1,2}(?![\d.])/gu, ' ')
		.replace(LIST_INDEX, ' ')
		.replace(/\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*%/g, ' ')
		.replace(/\d+(?:\.\d+)?\s*%/g, ' ')
		.replace(/(?<![A-ZА-ЯЁ])[XХ]\s*\d+|\d+\s*[XХ](?![A-ZА-ЯЁ])/gu, ' ');
	return (cleaned.match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter(n => n > 0);
}

function segments(line: string) {
	const marks: { part: Part; index: number; end: number }[] = [];
	for (const [part, pattern] of PARTS) {
		for (const match of line.matchAll(new RegExp(pattern.source, 'gu'))) {
			marks.push({
				part,
				index: match.index,
				end: match.index + match[0].length
			});
		}
	}
	marks.sort((a, b) => a.index - b.index);
	const kept = marks.filter(
		(mark, i) => i === 0 || mark.index >= marks[i - 1]!.end
	);
	return kept.map((mark, i) => ({
		part: mark.part,
		text: line.slice(mark.index, kept[i + 1]?.index ?? line.length)
	}));
}

function stopNumbers(segment: string) {
	return numbers(segment.replace(STOP, ' '));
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
	let byMarket = false;
	let inTargets = false;

	for (const raw of lines) {
		// "Стоп: 0.40 (риск 1%)"
		const line = raw.replace(/\([^)]*\)/g, note =>
			NOISE.test(note) ? ' ' : note
		);
		if (NOISE.test(line)) {
			inTargets = false;
			continue;
		}
		const parts = segments(line);
		for (const { part, text: segment } of parts) {
			if (part === 'stop') {
				inTargets = false;
				const value = stopNumbers(segment)[0];
				if (value !== undefined && stop === null) stop = value;
			} else if (part === 'target') {
				inTargets = true;
				targets.push(...numbers(segment));
			} else {
				inTargets = false;
				if (MARKET.test(segment)) {
					byMarket = true;
					continue;
				}
				const values = numbers(segment);
				if (values.length >= 2) {
					entry = (values[0]! + values[1]!) / 2;
				} else if (values.length === 1) {
					entry = values[0]!;
				}
			}
		}
		if (parts.length) continue;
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

	const ignored = targets.filter(target => !validTargets.includes(target));
	const signal: ParsedSignal = {
		kind: 'signal',
		symbol,
		side,
		entry,
		stop,
		targets: [...new Set(validTargets)],
		...(entry === null && !byMarket && { noEntry: true }),
		...(ignored.length && { ignored })
	};
	return signal;
}

function stopPrice(raw: string) {
	const text = raw
		.replace(HOURS, ' ')
		.replace(TIMEFRAME, ' ')
		.replace(/\d+(?:\.\d+)?\s*%/g, ' ');
	for (const pattern of WEEX_PRICE) {
		const match = pattern.exec(text);
		if (match) return Number(match[1]);
	}
	const word = STOP.exec(text);
	if (!word) return;
	const first = (part: string) =>
		numbers(part.replace(TAKE_REF, ' ').replace(STOP, ' '))[0];
	const after = text.slice(word.index + word[0].length);
	const target = STOP_TARGET.exec(after);
	if (target) return Number(target[1]);
	const value = first(after);
	if (value !== undefined) return value;
	// "На 0.86 переставил стоп", but not a price from another part of the post
	const before = text
		.slice(0, word.index)
		.split(/[,;\n]/)
		.at(-1)!;
	return MOVE.test(before) ? first(before) : undefined;
}

function fractionOf(text: string) {
	const digits = /(?<![\d./])([1-3])\/([2-5])(?![\d./])/u.exec(text);
	if (digits) return Math.round((100 * Number(digits[1])) / Number(digits[2]));
	return /(?<![А-ЯЁ])ПОЛОВИН/u.test(text) ? 50 : 33;
}

function percentOf(text: string) {
	for (const pattern of PERCENTS) {
		const value = Number(pattern.exec(text)?.[1] ?? 0);
		if (value) return value;
	}
	return FRACTION_CUT.test(text) ? fractionOf(text) : null;
}

function takeOf(text: string) {
	const cut = TAKE_CUT.exec(text)?.[0] ?? text;
	const [first] = TAKE_ORDINALS.map(([pattern, take]) => ({
		take,
		index: cut.search(pattern)
	}))
		.filter(({ index }) => index >= 0)
		.sort((a, b) => a.index - b.index);
	if (first) return first.take;
	const numbered = new RegExp(NUMBERED, 'u').exec(cut);
	return numbered ? Number(numbered[1] ?? numbered[2]) : null;
}

function findAction(text: string, partial: boolean, isClose: boolean) {
	if (isClose) return { action: 'CLOSE' as const };
	if (
		BREAKEVEN_PHRASE.test(text) ||
		(STOP.test(text) && BREAKEVEN.test(text))
	) {
		return { action: 'BREAKEVEN' as const };
	}
	if (STOP.test(text) && (MOVE.test(text) || STOP_AT.test(text))) {
		const price = stopPrice(text);
		if (price !== undefined) return { action: 'MOVE_STOP' as const, price };
	}
	if (partial) return { action: 'PARTIAL' as const };
	if (CANCEL_LIMIT.test(text)) return { action: 'CANCEL_ENTRY' as const };
	return null;
}

function parseUpdate(post: string): ParsedUpdate | null {
	if (post.length > MAX_COMMAND) return null;
	const doubtful = PART_OR_RESULT.test(post);
	const said = post
		.split(SENTENCE_END)
		.filter(sentence => !NOT_NOW.test(sentence))
		.join('\n')
		.replace(RESULT_PERCENT, ' ')
		.replace(BARE_PERCENT, ' ')
		.trim();
	const newTake = NEW_TAKE.exec(said);
	const text = newTake ? said.replace(newTake[0], ' ') : said;

	const negated = NEGATED.test(text);
	const named = TAKE_CUT.test(text) || FRACTION_CUT.test(text);
	const closes =
		CLOSE.test(text) || (post.length <= 40 && WE_CLOSED.test(text));
	const whole = WHOLE_CUT.test(text) || (closes && FULL.test(text));
	const isClose =
		!negated && (whole || (closes && !named && !PARTS_MENTIONED.test(text)));
	const unsure =
		!whole &&
		(doubtful ||
			text.split('\n').some(line => CLOSE.test(line) && PART_HINT.test(line)));
	const partial = !isClose && !negated && (named || PART_CUT.test(text));

	const base = { kind: 'update' as const, symbol: findSymbol(said) };
	const found = findAction(text, partial, isClose);
	if (!found) {
		if (!newTake) return null;
		return {
			...base,
			action: 'MOVE_TAKE',
			price: Number(newTake[1] ?? newTake[2]),
			all: false,
			partial: false,
			percent: null,
			ofInitial: false,
			take: takeOf(said)
		};
	}
	const percent = partial ? percentOf(text) : null;
	return {
		price: null,
		...base,
		...found,
		all: (isClose ? CLOSE_ALL : ALL_POSITIONS).test(text),
		partial,
		percent,
		ofInitial: percent !== null && OF_INITIAL.test(text),
		take: partial ? takeOf(text) : null,
		...(isClose && unsure && { unsure })
	};
}

export function parseMessage(raw: string): ParseResult {
	if (!raw || !raw.trim()) return { kind: 'none', reason: 'empty' };
	const text = normalize(raw);
	const lines = text.split('\n').map(line => line.trim());

	if (findSide(text) !== null) {
		const hasStop = lines.some(line =>
			segments(line).some(
				({ part, text: segment }) =>
					part === 'stop' && stopNumbers(segment).length > 0
			)
		);
		const isSignal = lines.some(line => SIGNAL_LINE.test(line));
		const signal: ParseResult = hasStop
			? parseSignal(text, lines)
			: { kind: 'none', reason: 'a signal without a stop' };
		if (signal.kind === 'signal' || isSignal) return signal;
	}
	const update = parseUpdate(text);
	if (update) return update;
	const closes =
		text.length <= MAX_COMMAND &&
		I_CLOSE.test(text) &&
		![NEGATED, PARTS_MENTIONED, TAKE_CUT, FRACTION_CUT].some(part =>
			part.test(text)
		);
	return { kind: 'none', reason: 'not a signal', ...(closes && { closes }) };
}
