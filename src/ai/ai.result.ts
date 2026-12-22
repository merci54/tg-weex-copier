import { z } from 'zod';
import type { ParseResult, ParsedSignal } from '../parser/signal.types';

export const AiOutput = z.object({
	kind: z.enum(['signal', 'update', 'none']),
	symbol: z.string().nullable(),
	side: z.enum(['LONG', 'SHORT']).nullable(),
	entry: z.number().nullable(),
	stop: z.number().nullable(),
	targets: z.array(z.number()),
	action: z
		.enum(['BREAKEVEN', 'CLOSE', 'MOVE_STOP', 'PARTIAL', 'CANCEL_ENTRY'])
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
	conflict: string | null;
}

function cleanSymbol(value: string | null) {
	if (!value) return null;
	const symbol = value
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, '')
		.replace(/USDT$/, '');
	return symbol || null;
}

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
		if (output.action === 'MOVE_STOP' && !output.price) {
			return { kind: 'none', reason: 'AI move stop without price' };
		}
		return {
			kind: 'update',
			action: output.action,
			symbol: cleanSymbol(output.symbol),
			price: output.action === 'MOVE_STOP' ? output.price : null,
			all: output.all,
			partial: output.action === 'PARTIAL' || output.partial,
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

function sameSignal(a: ParsedSignal, b: ParsedSignal) {
	return (
		a.symbol === b.symbol &&
		a.side === b.side &&
		Math.abs(a.stop - b.stop) / a.stop < 0.001
	);
}

export function combine(parser: ParseResult, ai: ParseResult | null): Combined {
	if (!ai) return { result: parser, source: 'parser', conflict: null };
	if (parser.kind === 'signal') {
		if (ai.kind === 'signal' && sameSignal(parser, ai)) {
			return { result: parser, source: 'both', conflict: null };
		}
		return {
			result: { kind: 'none', reason: 'parser and AI disagree' },
			source: 'both',
			conflict:
				ai.kind === 'signal'
					? `parser ${parser.side} ${parser.symbol} stop ${parser.stop}, AI ${ai.side} ${ai.symbol} stop ${ai.stop}`
					: `parser sees ${parser.side} ${parser.symbol}, AI sees ${ai.kind}`
		};
	}
	if (parser.kind === 'update') {
		if (ai.kind === 'none') return { result: ai, source: 'ai', conflict: null };
		if (ai.kind === 'update' && ai.action === parser.action) {
			return {
				result: {
					...ai,
					price: ai.price ?? parser.price,
					ofInitial: ai.ofInitial || parser.ofInitial
				},
				source: 'both',
				conflict: null
			};
		}
		return {
			result: { kind: 'none', reason: 'parser and AI disagree' },
			source: 'both',
			conflict: `parser says ${parser.action}, AI says ${ai.kind === 'update' ? ai.action : ai.kind}`
		};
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
	if (ai.kind === 'update' && (ai.action === 'CLOSE' || ai.all)) {
		const what = ai.all ? `${ai.action} on all positions` : ai.action;
		return {
			result: { kind: 'none', reason: 'AI alone cannot close positions' },
			source: 'ai',
			conflict: `AI sees ${what}, the parser sees nothing`
		};
	}
	return {
		result: ai,
		source: ai.kind === 'none' ? 'both' : 'ai',
		conflict: null
	};
}
