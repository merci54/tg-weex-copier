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

describe('parseMessage: community format', () => {
	const footer =
		'\n\nРМ берите такой, чтобы потеря в случае стопа была не больше 1-3% от депозита!\nПосле первой фиксации-стоп в бу!';

	it('does not take the risk line as a target', () => {
		const signal = asSignal(
			`AAA SHORT⬇️\n🔴Вход: рынок\n❌Стоп: 5.5\n✅Цели: 5.1; 4.8; 4.2${footer}`
		);
		expect(signal).toMatchObject({
			symbol: 'AAA',
			side: 'SHORT',
			entry: null,
			stop: 5.5,
			targets: [5.1, 4.8, 4.2]
		});
	});

	it('reads market with a reference price as market', () => {
		const signal = asSignal(
			`BBB LONG⬆️\n🔴Вход: рынок(12.5)\n❌Стоп: 11.9\n✅Цели: 13.1; 13.8${footer}`
		);
		expect(signal.entry).toBeNull();
	});

	it('reads a limit entry', () => {
		const signal = asSignal(
			`CCC SHORT⬇️\n🔴Вход: лимитка 0.42\n❌Стоп: 0.45\n✅Цели: 0.39; 0.35${footer}`
		);
		expect(signal.entry).toBe(0.42);
	});

	it('understands LONG typed with a cyrillic letter', () => {
		const signal = asSignal(
			`DDD LОNG⬆️\n🔴Вход: рынок\n❌Стоп: 90\n✅Цели: 95; 99${footer}`
		);
		expect(signal.side).toBe('LONG');
	});

	it('reads a ticker that starts with digits', () => {
		const signal = asSignal(
			`1000XEC SHORT⬇️\n🔴Вход: рынок\n❌Стоп: 0.004865\n✅Цели: 0.004575; 0.004215${footer}`
		);
		expect(signal.symbol).toBe('1000XEC');
	});

	it('reads a ticker made of digits before USDT', () => {
		const signal = asSignal(
			`4USDT LONG⬆️\n🔴Вход: рынок\n❌Стоп: 0.00852\n✅Цели: 0.00933; 0.010185${footer}`
		);
		expect(signal.symbol).toBe('4');
	});

	it('joins a price split by a space after the point', () => {
		const signal = asSignal(
			`EEE LONG⬆️\n🔴Вход: рынок\n❌Стоп: 0.259\n✅Цели: 0.299; 0. 3335; 0.373${footer}`
		);
		expect(signal.targets).toEqual([0.299, 0.3335, 0.373]);
	});

	it('reads metals and indices', () => {
		expect(
			asSignal(
				`XAU SHORT⬇️\n🔴Вход: рынок\n❌Стоп: 4073.8\n✅Цели: 4021; 4001; 3943${footer}`
			)
		).toMatchObject({
			symbol: 'XAU',
			stop: 4073.8,
			targets: [4021, 4001, 3943]
		});
		expect(
			asSignal(
				`SP500 short⬇️\n🔴Вход: рынок\n❌Стоп: 7645\n✅Цели: 7291${footer}`
			)
		).toMatchObject({ symbol: 'SP500', side: 'SHORT', targets: [7291] });
	});
});

describe('parseMessage: community updates', () => {
	it.each([
		['Закрыл🆗', 'CLOSE'],
		['Закрыл в бу, нет движения', 'CLOSE'],
		['Закрыл полностью у второго тейка', 'CLOSE'],
		['Принимаю решение закрыть в бу пока что', 'CLOSE'],
		['Стоп в бу', 'BREAKEVEN'],
		['Часть фикс и стоп в бу🆗', 'BREAKEVEN'],
		['Фиксирую первый тейк по рынку и стоп в бу🆗', 'BREAKEVEN'],
		['Стоп в бу двигаю, очень душат продажами', 'BREAKEVEN']
	])('%s → %s', (text, action) => {
		expect(parseMessage(text)).toMatchObject({ kind: 'update', action });
	});

	it('moves the stop to a price', () => {
		expect(parseMessage('Лимит отменил, стоп ставлю на 31.1')).toMatchObject({
			kind: 'update',
			action: 'MOVE_STOP',
			price: 31.1
		});
	});

	it.each([
		'Стоп в бу пока не ставлю',
		'Можно закрыть в бу перед новостями. Я держу',
		'Первая🆗',
		'Стоп❌'
	])('ignores "%s"', text => {
		expect(parseMessage(text).kind).toBe('none');
	});
});

describe('partial fixes', () => {
	it('reads a partial fix with breakeven', () => {
		expect(parseMessage('Часть фикс и стоп в бу🆗')).toMatchObject({
			kind: 'update',
			action: 'BREAKEVEN',
			partial: true,
			percent: null
		});
	});

	it('reads a percent fix with breakeven', () => {
		expect(parseMessage('Фикс 50% и стоп в бу')).toMatchObject({
			action: 'BREAKEVEN',
			partial: true,
			percent: 50
		});
	});

	it('reads a partial fix alone', () => {
		expect(parseMessage('Закрыл 40%')).toMatchObject({
			action: 'PARTIAL',
			partial: true,
			percent: 40
		});
	});

	it.each([
		'Тут фиксирую еще часть.(30% от изначального)\nНемного провтыкал с тейками, сори',
		'Фиксирую 30% от первоначальной позиции',
		'Закрыл 30% от начального объема'
	])('reads "%s" as a percent of the initial size', text => {
		expect(parseMessage(text)).toMatchObject({
			action: 'PARTIAL',
			percent: 30,
			ofInitial: true,
			take: null
		});
	});

	it.each(['Закрыл 40%', 'Фиксирую 30% от остатка'])(
		'reads "%s" as a percent of what is left',
		text => {
			expect(parseMessage(text)).toMatchObject({ ofInitial: false });
		}
	);

	it('reads which take is fixed', () => {
		expect(parseMessage('Фиксирую второй тейк по рынку🆗')).toMatchObject({
			action: 'PARTIAL',
			take: 2
		});
	});

	it.each([
		'Сутки ждать, чтоб получить 2% чистого… отвратительная монета',
		'Это часть пути😂',
		'50% маржи на рынок, 50% на лимитку'
	])('does not take "%s" as a fix', text => {
		expect(parseMessage(text).kind).toBe('none');
	});

	it.each(['Отменил лимитку', 'Лимитку снимаю, цена улетела'])(
		'reads "%s" as a cancelled entry',
		text => {
			expect(parseMessage(text)).toMatchObject({ action: 'CANCEL_ENTRY' });
		}
	);

	it('keeps a stop move next to a cancelled limit', () => {
		expect(parseMessage('Лимит отменил, стоп ставлю на 31.1')).toMatchObject({
			action: 'MOVE_STOP',
			price: 31.1
		});
	});

	it('keeps a full close as a close', () => {
		expect(parseMessage('Закрыл полностью')).toMatchObject({
			action: 'CLOSE',
			partial: false
		});
	});

	it('keeps plain breakeven without a fix', () => {
		expect(parseMessage('Стоп в бу')).toMatchObject({
			action: 'BREAKEVEN',
			partial: false
		});
	});
});

describe('leverage and update fixes', () => {
	it('keeps the entry after ТВХ', () => {
		expect(
			asSignal('#BTC LONG\nТВХ 62000\nСтоп 61000\nЦели 63000')
		).toMatchObject({ entry: 62000, stop: 61000, targets: [63000] });
	});

	it('still drops leverage like x10 and 20х', () => {
		expect(
			asSignal(
				'#ETH LONG x10\nВход 3000\nСтоп 2900\nЦели 3100, 3200\nПлечо 20х'
			)
		).toMatchObject({ entry: 3000, stop: 2900, targets: [3100, 3200] });
	});

	it.each([
		['Закрыли первый тейк', 1],
		['закрыл первый тейк, остальное держим', 1],
		['Закрываю второй тейк по рынку', 2]
	])('reads "%s" as a fix of a take', (text, take) => {
		expect(parseMessage(text)).toMatchObject({
			kind: 'update',
			action: 'PARTIAL',
			partial: true,
			take
		});
	});

	it.each([
		['ETH шорт закрыл половину', 50],
		['Закрываю половину позиции', 50],
		['Закрыл треть', 33]
	])('reads "%s" as a part close', (text, percent) => {
		expect(parseMessage(text)).toMatchObject({
			kind: 'update',
			action: 'PARTIAL',
			partial: true,
			percent,
			take: null
		});
	});

	it('takes the stop price after the stop word, not the take number', () => {
		expect(parseMessage('Тейк 2 взят, стоп переносим на 1.25')).toMatchObject({
			action: 'MOVE_STOP',
			price: 1.25,
			partial: false
		});
	});

	it('takes the stop price after НА', () => {
		expect(parseMessage('Цель 1 есть, переносим стоп на 0.512')).toMatchObject({
			action: 'MOVE_STOP',
			price: 0.512
		});
	});

	it('keeps breakeven after a take', () => {
		expect(parseMessage('Тейк 1 взят, стоп в бу')).toMatchObject({
			action: 'BREAKEVEN',
			price: null
		});
	});
});

describe('mixed lines and junk numbers', () => {
	it('reads the stop only after the stop word', () => {
		expect(
			asSignal('#BTC LONG\nВход 65000, стоп 64000\nЦели 66000, 67000')
		).toMatchObject({ entry: 65000, stop: 64000, targets: [66000, 67000] });
	});

	it('reads the entry after the entry word on a stop line', () => {
		expect(
			asSignal('#BTC SHORT\nСтоп 66000, вход 65000\nТейк 64000')
		).toMatchObject({ entry: 65000, stop: 66000, targets: [64000] });
	});

	it('splits a stop and a target on one line', () => {
		expect(asSignal('#BTC LONG\nВход 65000\nSL 64000 TP 66000')).toMatchObject({
			entry: 65000,
			stop: 64000,
			targets: [66000]
		});
	});

	it('drops a risk reward ratio from targets', () => {
		expect(
			asSignal('#BTC SHORT\nВход 65000\nСтоп 66000\nТейк 64000 (RR 1:3)')
		).toMatchObject({ targets: [64000] });
	});

	it.each(['15m', '1h', '4H', '1D', '15м'])('drops the timeframe %s', tf => {
		expect(
			asSignal(`#BTC SHORT ${tf}\nВход 65000\nСтоп 66000\nТейк 64000 ${tf}`)
		).toMatchObject({ entry: 65000, stop: 66000, targets: [64000] });
	});

	it('keeps a target followed by a dot', () => {
		expect(
			asSignal('#BTC LONG\nВход 65000\nСтоп 64000\nТейки: 66000. 67000. 68000')
		).toMatchObject({ targets: [66000, 67000, 68000] });
	});

	it('still drops small list numbers with a dot', () => {
		expect(
			asSignal('#BTC LONG\nВход 65000\nСтоп 64000\nТейки:\n1. 66000\n2. 67000')
		).toMatchObject({ targets: [66000, 67000] });
	});
});

describe('negations and stop moves', () => {
	it.each(['Не закрыл, держу', 'BTC закрыть не успел', 'не закрываю'])(
		'does not close on "%s"',
		text => {
			expect(parseMessage(text).kind).toBe('none');
		}
	);

	it('does not take the take number as a stop price', () => {
		expect(parseMessage('Переношу стоп на тейк 1').kind).toBe('none');
	});

	it('skips a number followed by РАЗ', () => {
		expect(parseMessage('Двигаю стоп в 2 раза ближе, на 3050')).toMatchObject({
			action: 'MOVE_STOP',
			price: 3050
		});
	});
});

describe('validateSignal: far targets', () => {
	it('keeps the far shitcoin targets the channel really posts', () => {
		const long: ParsedSignal = {
			kind: 'signal',
			symbol: 'IRYS',
			side: 'LONG',
			entry: null,
			stop: 0.0413,
			targets: [0.04595, 0.0487, 0.05965, 0.077]
		};
		expect(validateSignal(long, 0.04315, 15)).toBeNull();
		const short: ParsedSignal = {
			kind: 'signal',
			symbol: 'SYN',
			side: 'SHORT',
			entry: null,
			stop: 0.3385,
			targets: [0.253, 0.198, 0.0541]
		};
		expect(validateSignal(short, 0.3168, 15)).toBeNull();
	});

	it('rejects a long target more than 3x the entry', () => {
		const signal: ParsedSignal = {
			kind: 'signal',
			symbol: 'BTC',
			side: 'LONG',
			entry: 100,
			stop: 95,
			targets: [110, 1700]
		};
		expect(validateSignal(signal, 100, 10)).toMatch(/1700.*too far/);
	});

	it('rejects a short target below 5% of the market price', () => {
		const signal: ParsedSignal = {
			kind: 'signal',
			symbol: 'BTC',
			side: 'SHORT',
			entry: null,
			stop: 105,
			targets: [90, 3]
		};
		expect(validateSignal(signal, 100, 10)).toMatch(/3 .*too far/);
	});
});
