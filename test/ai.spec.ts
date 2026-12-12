import { type AiOutput, combine, fromAi } from '../src/ai/ai.result';
import type { ParseResult } from '../src/parser/signal.types';

const empty: AiOutput = {
	kind: 'none',
	symbol: null,
	side: null,
	entry: null,
	stop: null,
	targets: [],
	action: null,
	price: null,
	all: false,
	partial: false,
	percent: null,
	take: null,
	reason: 'chatter'
};

const signal: ParseResult = {
	kind: 'signal',
	symbol: 'XRP',
	side: 'SHORT',
	entry: null,
	stop: 2.5,
	targets: [2.3, 2.2]
};

describe('fromAi', () => {
	it('turns a signal into a parsed signal', () => {
		expect(
			fromAi({
				...empty,
				kind: 'signal',
				symbol: '#xrp/usdt',
				side: 'SHORT',
				stop: 2.5,
				targets: [2.3, 2.6, 2.2]
			})
		).toEqual(signal);
	});

	it('drops a signal without stop', () => {
		expect(
			fromAi({ ...empty, kind: 'signal', symbol: 'XRP', side: 'LONG' }).kind
		).toBe('none');
	});

	it('drops a signal with all targets on the wrong side', () => {
		expect(
			fromAi({
				...empty,
				kind: 'signal',
				symbol: 'XRP',
				side: 'LONG',
				stop: 2.5,
				targets: [2.3]
			}).kind
		).toBe('none');
	});

	it('keeps an update', () => {
		expect(
			fromAi({ ...empty, kind: 'update', action: 'BREAKEVEN', price: 3 })
		).toEqual({
			kind: 'update',
			action: 'BREAKEVEN',
			symbol: null,
			price: null,
			all: false,
			partial: false,
			percent: null,
			take: null
		});
	});

	it('drops a move stop without price', () => {
		expect(fromAi({ ...empty, kind: 'update', action: 'MOVE_STOP' }).kind).toBe(
			'none'
		);
	});
});

describe('combine', () => {
	it('uses the parser when AI is off', () => {
		expect(combine(signal, null)).toEqual({
			result: signal,
			source: 'parser',
			conflict: null
		});
	});

	it('keeps the parser signal when both agree', () => {
		const ai = { ...signal, entry: 2.4, targets: [2.3] } as ParseResult;
		expect(combine(signal, ai)).toEqual({
			result: signal,
			source: 'both',
			conflict: null
		});
	});

	it('skips a signal when AI sees another stop', () => {
		const ai = { ...signal, stop: 2.7 } as ParseResult;
		const combined = combine(signal, ai);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/стоп 2.7/);
	});

	it('skips a signal when AI sees nothing', () => {
		const combined = combine(signal, { kind: 'none', reason: 'AI: review' });
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/AI видит none/);
	});

	it('takes a signal the parser missed', () => {
		const combined = combine({ kind: 'none', reason: 'no' }, signal);
		expect(combined).toEqual({ result: signal, source: 'ai', conflict: null });
	});

	it('lets AI veto a parser update', () => {
		const update: ParseResult = {
			kind: 'update',
			action: 'CLOSE',
			symbol: null,
			price: null,
			all: false,
			partial: false,
			percent: null,
			take: null
		};
		const combined = combine(update, { kind: 'none', reason: 'AI: story' });
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toBeNull();
	});

	it('skips an update when actions differ', () => {
		const close: ParseResult = {
			kind: 'update',
			action: 'CLOSE',
			symbol: null,
			price: null,
			all: false,
			partial: false,
			percent: null,
			take: null
		};
		const combined = combine(close, { ...close, action: 'BREAKEVEN' });
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/BREAKEVEN/);
	});
});
