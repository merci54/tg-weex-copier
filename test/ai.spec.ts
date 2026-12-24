import Anthropic from '@anthropic-ai/sdk';
import { needsAi } from '../src/ai/ai.gate';
import { type AiOutput, combine, fromAi } from '../src/ai/ai.result';
import { ClaudeReader } from '../src/ai/claude.reader';
import { parseMessage } from '../src/parser/signal.parser';
import type {
	ParsedSignal,
	ParsedUpdate,
	ParseResult
} from '../src/parser/signal.types';
import { skipWaits } from './harness';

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

const signal: ParsedSignal = {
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

	it('keeps the entry it reads', () => {
		const signal = { ...empty, kind: 'signal', symbol: 'RIVER' } as const;
		const read = fromAi({
			...signal,
			side: 'LONG',
			entry: 1.02,
			stop: 0.9,
			targets: [1.1]
		});
		expect(read).toMatchObject({ kind: 'signal', entry: 1.02 });
	});

	it('drops a signal without stop', () => {
		const output = {
			...empty,
			kind: 'signal' as const,
			symbol: 'XRP',
			side: 'LONG' as const,
			targets: [3]
		};
		expect(fromAi(output).kind).toBe('none');
		expect(fromAi({ ...output, stop: 2 }).kind).toBe('signal');
	});

	it('takes an entry of zero for a market entry', () => {
		expect(
			fromAi({
				...empty,
				kind: 'signal',
				symbol: 'XRP',
				side: 'SHORT',
				entry: 0,
				stop: 2.5,
				targets: [2.3, 2.2]
			})
		).toEqual(signal);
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

	it('keeps the price of a take the author moves', () => {
		const move = { ...empty, kind: 'update', action: 'MOVE_TAKE' } as const;
		expect(fromAi({ ...move, price: 82.36, take: 2 })).toMatchObject({
			action: 'MOVE_TAKE',
			price: 82.36,
			take: 2,
			partial: false
		});
	});

	it('drops a percent of 100 and more, it is not a part', () => {
		const part = { ...empty, kind: 'update', action: 'PARTIAL' } as const;
		expect(fromAi({ ...part, percent: 100 })).toMatchObject({ percent: null });
		expect(fromAi({ ...part, percent: 50 })).toMatchObject({ percent: 50 });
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
		const ai: ParseResult = { ...signal, stop: 2.501 };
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
		expect(combined.conflict).toMatch(/AI sees CLOSE, the parser/);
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

	it('does not enter by market on a guess when AI reads a price', () => {
		const limit: ParsedSignal = { ...signal, entry: 2.4 };
		const guess: ParsedSignal = { ...signal, noEntry: true };
		const combined = combine(guess, limit);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/market.*2.4/);
		expect(combine(guess, signal).result).toEqual(guess);
	});

	it('believes the entry that is written in the post', () => {
		const limit: ParsedSignal = { ...signal, entry: 2.4 };
		for (const [parser, ai] of [
			[signal, limit],
			[limit, signal]
		] as const) {
			const combined = combine(parser, ai);
			expect(combined.result).toEqual(parser);
			expect(combined.conflict).toBeNull();
			expect(combined.note).toMatch(/entry (2.4.*market|market.*2.4)/);
		}
	});

	it('does not mind a tiny difference between two entries', () => {
		const parser = { ...signal, entry: 2.4 };
		expect(combine(parser, { ...signal, entry: 2.4001 })).toMatchObject({
			result: parser,
			conflict: null
		});
		expect(combine(parser, { ...signal, entry: 2.4001 }).note).toBeFalsy();
		expect(combine(parser, { ...signal, entry: 2.45 }).note).toMatch(/2\.45/);
	});

	it('trades the parser version and mentions other targets', () => {
		const ai: ParseResult = { ...signal, targets: [2.3, 2.2, 2.1] };
		const combined = combine(signal, ai);
		expect(combined.result).toEqual(signal);
		expect(combined.conflict).toBeNull();
		expect(combined.note).toMatch(/2.3, 2.2, 2.1/);
	});

	const update = (
		action: ParsedUpdate['action'],
		rest: Partial<ParsedUpdate> = {}
	): ParsedUpdate => ({
		kind: 'update',
		action,
		symbol: null,
		price: null,
		all: false,
		partial: action === 'PARTIAL',
		percent: null,
		ofInitial: false,
		take: null,
		...rest
	});

	it('does nothing when Claude sees a signal in a command', () => {
		const { result, conflict } = combine(update('BREAKEVEN'), signal);
		expect(result.kind).toBe('none');
		expect(conflict).toMatch(/BREAKEVEN, AI says signal/);
	});

	it('does not close on a doubtful post that Claude has not read', () => {
		const close = update('CLOSE', { unsure: true });
		const { result, conflict } = combine(close, null);
		expect(result.kind).toBe('none');
		expect(conflict).toMatch(/CLOSE.*part/);
		expect(combine(close, update('CLOSE')).result).toEqual(update('CLOSE'));
		expect(combine(close, update('PARTIAL')).result).toEqual(update('PARTIAL'));
	});

	it('marks a part that only Claude saw', () => {
		const none: ParseResult = { kind: 'none', reason: 'no' };
		const part = update('PARTIAL', { take: 1 });
		expect(combine(none, part).result).toEqual({ ...part, unsure: true });
		expect(combine(part, part).result).toEqual(part);
		const both = update('BREAKEVEN', { partial: true, percent: 50 });
		expect(combine(update('BREAKEVEN'), both).result).toEqual({
			...both,
			unsure: true
		});
	});

	it('sells no part that Claude does not see, but says so', () => {
		const both = update('BREAKEVEN', { partial: true, percent: 50, take: 1 });
		const { result, note } = combine(both, update('BREAKEVEN'));
		expect(result).toEqual(update('BREAKEVEN'));
		expect(note).toMatch(/parser.*part 50%.*AI/);
	});

	it('takes the price of a stop from one of the two', () => {
		const noPrice = update('MOVE_STOP');
		const moved = update('MOVE_STOP', { price: 2.4 });
		const none: ParseResult = { kind: 'none', reason: 'no' };
		expect(combine(moved, noPrice).result).toEqual(moved);
		expect(combine(none, moved).result).toEqual(moved);
	});

	it('passes a moved stop on even without a price, so the owner hears of it', () => {
		const none: ParseResult = { kind: 'none', reason: 'no' };
		const noPrice = update('MOVE_STOP');
		expect(combine(none, noPrice)).toMatchObject({
			result: noPrice,
			conflict: null
		});
	});

	it('closes everything only when both say so', () => {
		const one = update('CLOSE');
		const all = update('CLOSE', { all: true });
		expect(combine(one, all).result).toMatchObject({ all: false });
		expect(combine(all, one).result).toMatchObject({ all: false });
		expect(combine(all, all).result).toMatchObject({ all: true });
	});

	it('takes the coin from either, the one of Claude first', () => {
		const xrp = update('CLOSE', { symbol: 'XRP' });
		const ada = update('CLOSE', { symbol: 'ADA' });
		expect(combine(update('CLOSE'), xrp).result).toEqual(xrp);
		expect(combine(xrp, update('CLOSE')).result).toEqual(xrp);
		// "BTC падает, закрываю": the parser takes the first Latin word for a coin
		expect(combine(xrp, ada).result).toEqual(ada);
	});

	it('closes on two readers although a side remark stands next to it', () => {
		const text = 'Закрыл, не буду держать на ночь';
		const parsed = parseMessage(text);
		expect(parsed.kind).toBe('none');
		expect(combine(parsed, update('CLOSE')).result).toEqual(update('CLOSE'));
		expect(combine(parsed, update('CLOSE', { all: true })).result.kind).toBe(
			'none'
		);
		expect(combine(parsed, { kind: 'none', reason: '' }).result.kind).toBe(
			'none'
		);
		const half = update('CLOSE', { partial: true, percent: 50 });
		expect(combine(parsed, half).result.kind).toBe('none');
	});

	it.each([
		'Не закрыл, не буду спешить',
		'Можно было закрыть, надеюсь все успели',
		'Закрыл часть, не буду рисковать',
		'Красиво идём'
	])('never closes "%s" on the word of Claude', text => {
		const { result } = combine(parseMessage(text), update('CLOSE'));
		expect(result).not.toMatchObject({ action: 'CLOSE' });
	});

	it.each([
		['BREAKEVEN', {}],
		['MOVE_STOP', { price: 1.02 }]
	] as const)('sells no part that Claude does not see in %s', (name, extra) => {
		const combined = combine(update('PARTIAL'), update(name, extra));
		expect(combined.result).toEqual(update(name, extra));
		expect(combined.note).toMatch(/PARTIAL/);
	});

	it('sells the part that Claude sees next to breakeven', () => {
		const ai = update('BREAKEVEN', { partial: true, percent: 50 });
		expect(combine(update('CLOSE'), ai).result).toEqual(ai);
		expect(combine(update('PARTIAL', { percent: 50 }), ai).result).toEqual(ai);
	});

	it('keeps a percent and a take that only one of them saw', () => {
		const plain = update('BREAKEVEN', { partial: true });
		const rich = { ...plain, percent: 50, take: 1 };
		expect(combine(rich, plain).result).toEqual(rich);
		expect(combine(plain, rich).result).toEqual(rich);
	});

	it.each([
		[
			'percent',
			update('PARTIAL', { percent: 50 }),
			update('PARTIAL', { percent: 30 })
		],
		['take', update('PARTIAL', { take: 1 }), update('PARTIAL', { take: 2 })],
		[
			'price',
			update('MOVE_STOP', { price: 2 }),
			update('MOVE_STOP', { price: 2.1 })
		]
	])('asks the owner when the %s differs', (_what, parser, ai) => {
		const combined = combine(parser, ai);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/parser.*AI/s);
	});

	it.each([
		['CLOSE', 'PARTIAL', 'PARTIAL', true],
		['CLOSE', 'BREAKEVEN', 'BREAKEVEN', false],
		['CLOSE', 'CANCEL_ENTRY', 'CANCEL_ENTRY', false]
	] as const)('of %s and %s does %s and says so', (a, b, action, partial) => {
		for (const pair of [
			[a, b],
			[b, a]
		] as const) {
			const read = pair.map(name => update(name)) as [
				ParsedUpdate,
				ParsedUpdate
			];
			const combined = combine(...read);
			expect(combined.result).toMatchObject({ action, partial, price: null });
			expect(combined.conflict).toBeNull();
			expect(combined.note).toMatch(new RegExp(`${pair[0]}.*${pair[1]}`));
		}
	});

	it.each([
		['BREAKEVEN', 'BREAKEVEN'],
		['MOVE_STOP', 'PARTIAL']
	] as const)(
		'sells the part Claude sees where the parser sees %s',
		(a, action) => {
			const parser = update(a, a === 'MOVE_STOP' ? { price: 2 } : {});
			const combined = combine(parser, update('PARTIAL', { partial: true }));
			expect(combined.result).toMatchObject({
				action,
				partial: true,
				price: null
			});
		}
	);

	it('takes "a third" for the same part as 33.3%', () => {
		const third = update('PARTIAL', { percent: 33 });
		const exact = update('PARTIAL', { percent: 33.3 });
		expect(combine(third, exact).result).toEqual(third);
	});

	it('never sells for a take the author only moves', () => {
		const move = update('MOVE_TAKE', { price: 0.86 });
		expect(combine(move, move).result).toEqual(move);
		expect(combine(move, update('PARTIAL')).conflict).toBeTruthy();
		expect(combine(update('PARTIAL'), move).conflict).toBeTruthy();
	});

	it('skips two different stops', () => {
		const combined = combine(
			update('BREAKEVEN'),
			update('MOVE_STOP', { price: 2 })
		);
		expect(combined.result.kind).toBe('none');
		expect(combined.conflict).toMatch(/BREAKEVEN.*MOVE_STOP/);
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

	it.each([
		'Эту фигню давайте закроем, не моя монетка',
		'Часть прикрыл',
		'Третью прикрою руками',
		'Вышел',
		'Всем доброе утро!'
	])('asks AI about "%s", new words for old commands keep coming', text => {
		expect(needsAi(text, { kind: 'none', reason: 'no' })).toBe(true);
	});

	it.each(['🔥🔥🔥', '👍', '100%', ''])(
		'has nothing to ask about "%s"',
		text => {
			expect(needsAi(text, { kind: 'none', reason: 'no' })).toBe(false);
		}
	);
});

describe('ClaudeReader', () => {
	const failure = (status?: number) =>
		Object.assign(new Error(`failed ${status}`), { status });

	function reader(...answers: (Error | AiOutput)[]) {
		const parse = jest.fn(async () => {
			const answer = answers.shift()!;
			if (answer instanceof Error) throw answer;
			return { stop_reason: 'end_turn', parsed_output: answer };
		});
		jest
			.mocked(Anthropic)
			.mockImplementation(() => ({ beta: { messages: { parse } } }) as never);
		return { parse, claude: new ClaudeReader('test-key', 'test-model') };
	}

	afterEach(() => jest.restoreAllMocks());

	it('does not leave retries to the library, it repeats timeouts too', () => {
		new ClaudeReader('test-key', 'test-model');
		expect(Anthropic).toHaveBeenCalledWith(
			expect.objectContaining({ timeout: 20_000, maxRetries: 0 })
		);
	});

	it.each([429, 500, 529])('asks once more after %s', async status => {
		skipWaits();
		const { parse, claude } = reader(failure(status), empty);
		await expect(claude.read('text', null)).resolves.toMatchObject({
			kind: 'none'
		});
		expect(parse).toHaveBeenCalledTimes(2);
	});

	it.each([
		['Закрыл ADA', null, 'ADA'],
		['Закрыл', 'ADA📌 пробили уровень', 'ADA'],
		['Закрыл кардано', null, null],
		['Закрыл', null, null]
	])(
		'believes the coin of "%s" after "%s" is %s',
		async (text, replied, symbol) => {
			const { claude } = reader({
				...empty,
				kind: 'update',
				action: 'CLOSE',
				symbol: 'ADA'
			});
			await expect(claude.read(text, replied)).resolves.toMatchObject({
				action: 'CLOSE',
				symbol
			});
		}
	);

	it('gives up after the second failure', async () => {
		skipWaits();
		const { parse, claude } = reader(failure(529), failure(529), empty);
		await expect(claude.read('text', null)).rejects.toThrow('529');
		expect(parse).toHaveBeenCalledTimes(2);
	});

	it.each([
		['a bad request', failure(400)],
		[
			'a timeout',
			Object.assign(new Error('timed out'), {
				name: 'APIConnectionTimeoutError'
			})
		]
	])('does not repeat %s', async (_what, error) => {
		skipWaits();
		const { parse, claude } = reader(error, empty);
		await expect(claude.read('text', null)).rejects.toThrow();
		expect(parse).toHaveBeenCalledTimes(1);
	});
});
