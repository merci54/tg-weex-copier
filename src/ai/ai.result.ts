import { z } from 'zod';
import type {
	ParseResult,
	ParsedSignal,
	ParsedUpdate,
	UpdateAction
} from '../parser/signal.types';

export const AiOutput = z.object({
	kind: z.enum(['signal', 'update', 'none']),
	symbol: z.string().nullable(),
	side: z.enum(['LONG', 'SHORT']).nullable(),
	entry: z.number().nullable(),
	stop: z.number().nullable(),
	targets: z.array(z.number()),
	action: z
		.enum([
			'BREAKEVEN',
			'CLOSE',
			'MOVE_STOP',
			'PARTIAL',
			'CANCEL_ENTRY',
			'MOVE_TAKE'
		])
		.nullable(),
	price: z.number().nullable(),
	all: z.boolean(),
	partial: z.boolean(),
	percent: z.number().nullable(),
	ofInitial: z.boolean(),
	take: z.number().nullable(),
	reason: z.string()
});

export type AiOutput = z.infer<typeof AiOutput>;

export interface Combined {
	result: ParseResult;
	source: 'parser' | 'ai' | 'both';
	/** Why nothing is done, the owner has to look at the post */
	conflict: string | null;
	/** What the two read differently although the bot goes on */
	note?: string;
}

function cleanSymbol(value: string | null) {
	if (!value) return null;
	const symbol = value
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, '')
		.replace(/USDT$/, '');
	return symbol || null;
}

const NEEDS_PRICE: UpdateAction[] = ['MOVE_STOP', 'MOVE_TAKE'];

export function fromAi(output: AiOutput): ParseResult {
	if (output.kind === 'signal') {
		const symbol = cleanSymbol(output.symbol);
		const { side, stop, entry } = output;
		if (!symbol || !side || !stop || stop <= 0) {
			return { kind: 'none', reason: 'AI signal without symbol, side or stop' };
		}
		const targets = output.targets.filter(target =>
			side === 'LONG' ? target > stop : target < stop
		);
		if (!targets.length) {
			return { kind: 'none', reason: 'AI signal without targets' };
		}
		return {
			kind: 'signal',
			symbol,
			side,
			entry: entry && entry > 0 ? entry : null,
			stop,
			targets
		};
	}
	if (output.kind === 'update' && output.action) {
		const { action, price } = output;
		return {
			kind: 'update',
			action,
			symbol: cleanSymbol(output.symbol),
			price: NEEDS_PRICE.includes(action) && price && price > 0 ? price : null,
			all: output.all,
			partial: action === 'PARTIAL' || output.partial,
			percent:
				output.percent && output.percent > 0 && output.percent < 100
					? output.percent
					: null,
			ofInitial: output.ofInitial,
			take:
				output.take && output.take >= 1 && output.take <= 10
					? Math.round(output.take)
					: null
		};
	}
	return { kind: 'none', reason: `AI: ${output.reason || 'not a signal'}` };
}

const near = (a: number, b: number) => Math.abs(a - b) / a < 0.001;
/** "A third" is 33 for one and 33.3 for the other */
const samePercent = (a: number, b: number) => Math.abs(a - b) <= 1;

function disagree(conflict: string): Combined {
	return {
		result: { kind: 'none', reason: 'parser and AI disagree' },
		source: 'both',
		conflict
	};
}

function combineSignals(parser: ParsedSignal, ai: ParsedSignal): Combined {
	const say = ({ side, symbol, entry, stop }: ParsedSignal) =>
		`${side} ${symbol} entry ${entry ?? 'market'} stop ${stop}`;
	const same =
		parser.symbol === ai.symbol &&
		parser.side === ai.side &&
		near(parser.stop, ai.stop) &&
		!(parser.noEntry && ai.entry !== null);
	if (!same) return disagree(`parser ${say(parser)}, AI ${say(ai)}`);

	const other: string[] = [];
	const sameEntry =
		parser.entry && ai.entry
			? near(parser.entry, ai.entry)
			: parser.entry === ai.entry;
	if (!sameEntry) {
		other.push(
			`entry ${ai.entry ?? 'market'} instead of ${parser.entry ?? 'market'}`
		);
	}
	if (
		parser.targets.length !== ai.targets.length ||
		parser.targets.some((target, i) => !near(target, ai.targets[i]!))
	) {
		other.push(
			`targets ${ai.targets.join(', ')} instead of ${parser.targets.join(', ')}`
		);
	}
	return {
		result: parser,
		source: 'both',
		conflict: null,
		...(other.length && { note: `AI reads ${other.join(' and ')}` })
	};
}

export function describeUpdate(update: ParsedUpdate) {
	const { action, price, partial, percent, take, all, ofInitial } = update;
	return [
		action,
		price,
		partial && action !== 'PARTIAL' && 'with a part',
		percent && `${percent}%${ofInitial ? ' of the initial size' : ''}`,
		take && `take ${take}`,
		all && 'all'
	]
		.filter(Boolean)
		.join(' ');
}

/** Two different readings of one post: the milder action, if there is one */
const MILDER: [UpdateAction, UpdateAction, UpdateAction][] = [
	['CLOSE', 'PARTIAL', 'PARTIAL'],
	['CLOSE', 'BREAKEVEN', 'BREAKEVEN'],
	['CLOSE', 'CANCEL_ENTRY', 'CANCEL_ENTRY'],
	['PARTIAL', 'BREAKEVEN', 'BREAKEVEN'],
	['PARTIAL', 'MOVE_STOP', 'PARTIAL']
];

function combineUpdates(parser: ParsedUpdate, ai: ParsedUpdate): Combined {
	const say = `parser says ${describeUpdate(parser)}, AI says ${describeUpdate(ai)}`;
	const differ = (a: number | null, b: number | null, same = near) =>
		a !== null && b !== null && !same(a, b);
	const milder = MILDER.find(
		([a, b]) =>
			(parser.action === a && ai.action === b) ||
			(parser.action === b && ai.action === a)
	)?.[2];
	if (
		(parser.action !== ai.action && !milder) ||
		differ(parser.price, ai.price) ||
		differ(parser.percent, ai.percent, samePercent) ||
		differ(parser.take, ai.take)
	) {
		return disagree(say);
	}
	// The parser alone sells no part: the words may be about a plan or the past
	const partial = ai.action === 'CLOSE' ? parser.partial : ai.partial;
	// "Зафиксировал стоп на 1.02" sells nothing, it only moves the stop
	const action =
		milder && ai.action === 'MOVE_STOP' ? ai.action : (milder ?? parser.action);
	const onlyAi = partial && !parser.partial && parser.action !== 'CLOSE';
	return {
		result: {
			kind: 'update',
			action,
			// The parser takes any Latin word at the start of a line for a coin
			symbol: ai.symbol ?? parser.symbol,
			price: NEEDS_PRICE.includes(action) ? (parser.price ?? ai.price) : null,
			// Closing every trade is never done on one word
			all: parser.all && ai.all,
			partial,
			percent: partial ? (parser.percent ?? ai.percent) : null,
			ofInitial: partial && (parser.ofInitial || ai.ofInitial),
			take: partial ? (parser.take ?? ai.take) : ai.take,
			...(onlyAi && { unsure: true })
		},
		source: 'both',
		conflict: null,
		...((milder || (parser.partial && !partial)) && { note: say })
	};
}

export function combine(parser: ParseResult, ai: ParseResult | null): Combined {
	if (!ai) {
		if (parser.kind !== 'update' || !parser.unsure) {
			return { result: parser, source: 'parser', conflict: null };
		}
		return {
			result: { kind: 'none', reason: 'not sure that all is closed' },
			source: 'parser',
			conflict: `it looks like ${describeUpdate(parser)}, but the post may be about a part`
		};
	}
	if (parser.kind === 'signal') {
		return ai.kind === 'signal'
			? combineSignals(parser, ai)
			: disagree(
					`parser sees ${parser.side} ${parser.symbol}, AI sees ${ai.kind}`
				);
	}
	if (parser.kind === 'update') {
		if (ai.kind === 'none') return { result: ai, source: 'ai', conflict: null };
		return ai.kind === 'update'
			? combineUpdates(parser, ai)
			: disagree(`parser says ${parser.action}, AI says ${ai.kind}`);
	}
	if (ai.kind === 'signal') {
		return {
			result: {
				kind: 'none',
				reason: 'AI sees a signal the parser cannot read'
			},
			source: 'ai',
			conflict: `AI sees a signal the parser cannot read: ${ai.side} ${ai.symbol} stop ${ai.stop}`
		};
	}
	if (
		ai.kind === 'update' &&
		ai.action === 'CLOSE' &&
		!ai.all &&
		!ai.partial &&
		parser.closes
	) {
		return { result: ai, source: 'both', conflict: null };
	}
	if (ai.kind === 'update' && (ai.action === 'CLOSE' || ai.all)) {
		const what = ai.all ? `${ai.action} on all positions` : ai.action;
		return {
			result: { kind: 'none', reason: 'AI alone cannot close positions' },
			source: 'ai',
			conflict: `AI sees ${what}, the parser sees nothing`
		};
	}
	return {
		result: ai.kind === 'update' && ai.partial ? { ...ai, unsure: true } : ai,
		source: ai.kind === 'none' ? 'both' : 'ai',
		conflict: null
	};
}
