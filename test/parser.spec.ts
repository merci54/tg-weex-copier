import { parseMessage } from '../src/parser/signal.parser';
import { validateSignal } from '../src/parser/signal.validator';
import { ParsedSignal } from '../src/parser/signal.types';

const asSignal = (text: string) => {
	const result = parseMessage(text);
	if (result.kind !== 'signal') {
		throw new Error(`expected signal, got ${JSON.stringify(result)}`);
	}
	return result;
};

describe('parseMessage: signals', () => {
	it('parses a russian long with entry, stop and targets', () => {
		const signal = asSignal(`#PHAROS LONG 🚀
Вход: 0.7226
Стоп: 0.69
Цели: 0.757, 0.856`);
		expect(signal).toEqual({
			kind: 'signal',
			symbol: 'PHAROS',
			side: 'LONG',
			entry: 0.7226,
			stop: 0.69,
			targets: [0.757, 0.856]
		});
	});

	it('parses a market entry as null and numbered targets', () => {
		const signal = asSignal(`MAGMA/USDT ЛОНГ
Вход по рынку
Стоп-лосс: 0,26075
Тейки:
1) 0,291
2) 0,304
3) 0,32735
4) 0,3483`);
		expect(signal.symbol).toBe('MAGMA');
		expect(signal.entry).toBeNull();
		expect(signal.stop).toBe(0.26075);
		expect(signal.targets).toEqual([0.291, 0.304, 0.32735, 0.3483]);
	});

	it('parses english TP lines without taking TP numbers as prices', () => {
		const signal = asSignal(`BTWUSDT SHORT
Entry: 0.7683
SL: 0.8
TP1: 0.6945
TP2: 0.624
TP3: 0.54
TP4: 0.3925
Leverage: x10`);
		expect(signal.side).toBe('SHORT');
		expect(signal.symbol).toBe('BTW');
		expect(signal.targets).toEqual([0.6945, 0.624, 0.54, 0.3925]);
	});

	it('takes the middle of an entry range', () => {
		const signal = asSignal(`#ETH SHORT
Вход: 1690 - 1686
Стоп: 1697.5
Цель: 1664`);
		expect(signal.entry).toBe(1688);
	});

	it('ignores percentages and leverage', () => {
		const signal = asSignal(`#EDGE ШОРТ
Риск 1% от депо, плечо 20x
Вход: рынок
Стоп: 0.2655
Цели: 0.245 (5%) 0.237 0.217`);
		expect(signal.entry).toBeNull();
		expect(signal.targets).toEqual([0.245, 0.237, 0.217]);
	});
});

describe('parseMessage: not signals', () => {
	it.each([
		['ad', 'Подписывайся на наш VIP канал, скидка 50% только сегодня!'],
		['report', 'Итоги недели: +12R, 8 из 10 сделок в плюс'],
		['no stop', '#BTC LONG вход 60000 цели 61000 62000'],
		['both sides', '#BTC LONG или SHORT? Стоп 59000, цель 61000'],
		['empty', '   ']
	])('%s is not a signal', (_name, text) => {
		expect(parseMessage(text).kind).not.toBe('signal');
	});
});

describe('parseMessage: updates', () => {
	it('detects stop to breakeven', () => {
		expect(parseMessage('PHAROS: стоп в БУ')).toMatchObject({
			kind: 'update',
			action: 'BREAKEVEN',
			symbol: 'PHAROS'
		});
	});

	it('detects close without a symbol', () => {
		expect(parseMessage('Закрываем по текущим')).toMatchObject({
			kind: 'update',
			action: 'CLOSE',
			symbol: null
		});
	});

	it('detects stop move with price', () => {
		expect(parseMessage('#MAGMA переносим стоп на 0,28')).toMatchObject({
			kind: 'update',
			action: 'MOVE_STOP',
			price: 0.28
		});
	});
});

describe('validateSignal', () => {
	const base: ParsedSignal = {
		kind: 'signal',
		symbol: 'PHAROS',
		side: 'LONG',
		entry: 0.7226,
		stop: 0.69,
		targets: [0.757, 0.856]
	};

	it('accepts a correct long', () => {
		expect(validateSignal(base, 0.72, 15)).toBeNull();
	});

	it('rejects a long with stop above entry', () => {
		expect(validateSignal({ ...base, stop: 0.75 }, 0.72, 15)).toMatch(
			/wrong side/
		);
	});

	it('rejects a short with target above entry', () => {
		const short: ParsedSignal = {
			...base,
			side: 'SHORT',
			stop: 0.75,
			targets: [0.8]
		};
		expect(validateSignal(short, 0.72, 15)).toMatch(/target/);
	});

	it('rejects a too wide stop', () => {
		expect(validateSignal({ ...base, stop: 0.5 }, 0.72, 15)).toMatch(
			/distance/
		);
	});

	it('rejects when price already hit the stop', () => {
		expect(validateSignal(base, 0.68, 15)).toMatch(/past the stop/);
	});

	it('uses market price when entry is empty', () => {
		expect(validateSignal({ ...base, entry: null }, 0.72, 15)).toBeNull();
	});
});
