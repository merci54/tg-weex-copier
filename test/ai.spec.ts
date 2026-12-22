import Anthropic from '@anthropic-ai/sdk';
import { needsAi } from '../src/ai/ai.gate';
import { type AiOutput, combine, fromAi } from '../src/ai/ai.result';
import { ClaudeReader } from '../src/ai/claude.reader';
import { parseMessage } from '../src/parser/signal.parser';
import type { ParseResult } from '../src/parser/signal.types';

jest.mock('@anthropic-ai/sdk', () => ({
	__esModule: true,
	default: jest.fn()
}));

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
	ofInitial: false,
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
			ofInitial: false,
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
		expect(combined.conflict).toMatch(/stop 2.7/);
	});

	it('skips a signal when AI sees nothing', () => {
		const combined = combine(signal, { kind: 'none', reason: 'AI: review' });
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/AI sees none/);
	});

	it('does not trade a signal only AI can read', () => {
		const combined = combine({ kind: 'none', reason: 'no' }, signal);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(
			/AI sees a signal the parser cannot read/
		);
	});

	it('does not close on AI alone', () => {
		const close: ParseResult = {
			kind: 'update',
			action: 'CLOSE',
			symbol: null,
			price: null,
			all: false,
			partial: false,
			percent: null,
			ofInitial: false,
			take: null
		};
		const combined = combine({ kind: 'none', reason: 'no' }, close);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/CLOSE/);
	});

	it('does not act on all positions on AI alone', () => {
		const partial: ParseResult = {
			kind: 'update',
			action: 'PARTIAL',
			symbol: null,
			price: null,
			all: true,
			partial: true,
			percent: 50,
			ofInitial: false,
			take: null
		};
		const combined = combine({ kind: 'none', reason: 'no' }, partial);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/all positions/);
	});

	it('takes a breakeven the parser missed', () => {
		const breakeven: ParseResult = {
			kind: 'update',
			action: 'BREAKEVEN',
			symbol: 'XRP',
			price: null,
			all: false,
			partial: false,
			percent: null,
			ofInitial: false,
			take: null
		};
		expect(combine({ kind: 'none', reason: 'no' }, breakeven)).toEqual({
			result: breakeven,
			source: 'ai',
			conflict: null
		});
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
			ofInitial: false,
			take: null
		};
		const combined = combine(update, { kind: 'none', reason: 'AI: story' });
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toBeNull();
	});

	it('keeps "of the initial size" when only the parser saw it', () => {
		const part: ParseResult = {
			kind: 'update',
			action: 'PARTIAL',
			symbol: null,
			price: null,
			all: false,
			partial: true,
			percent: 30,
			ofInitial: true,
			take: null
		};
		expect(combine(part, { ...part, ofInitial: false }).result).toEqual(part);
		expect(combine({ ...part, ofInitial: false }, part).result).toEqual(part);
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
			ofInitial: false,
			take: null
		};
		const combined = combine(close, { ...close, action: 'BREAKEVEN' });
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/BREAKEVEN/);
	});
});

describe('needsAi', () => {
	it('asks AI when the parser found something', () => {
		const text = 'Стоп в бу';
		expect(needsAi(text, parseMessage(text))).toBe(true);
	});

	it.each([
		'ETH лонг от поддержки',
		'Вход сегодня не дали',
		'Тейк почти',
		'Закрыл руками',
		'Ставлю в безубыток',
		'Фиксирую',
		'sell the news'
	])('asks AI on a cue in "%s"', text => {
		expect(needsAi(text, { kind: 'none', reason: 'no' })).toBe(true);
	});

	it.each(['Всем доброе утро!', 'Рынок сегодня скучный', 'Будет интересно'])(
		'skips AI on chatter "%s"',
		text => {
			expect(needsAi(text, { kind: 'none', reason: 'no' })).toBe(false);
		}
	);
});

describe('ClaudeReader', () => {
	it('fails fast without retries', () => {
		new ClaudeReader('test-key', 'test-model');
		expect(Anthropic).toHaveBeenCalledWith(
			expect.objectContaining({ timeout: 20_000, maxRetries: 0 })
		);
	});
});
