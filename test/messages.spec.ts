import { esc } from '../src/common/look';
import { paperMark } from '../src/telegram/notifier.service';
import {
	closeMessage,
	duration,
	fillMessage,
	openMessage,
	partMessage,
	startMessage
} from '../src/trading/messages';

describe('startMessage', () => {
	const risk = {
		riskPerTradeUsd: 15,
		riskPerTradePct: 0,
		riskByTopic: new Map<number, number>()
	};

	it('lists what the bot goes on with and what does not work', () => {
		expect(
			startMessage({
				dryRun: false,
				paused: true,
				risk: { ...risk, riskByTopic: new Map([[110, 8]]) },
				open: [
					{ side: 'LONG', symbol: 'RIVERUSDT' },
					{ side: 'SHORT', symbol: 'ADAUSDT' }
				],
				unwatched: [],
				balance: 303.66,
				problems: ['Cannot open @forum/3: TIMEOUT']
			})
		).toBe(
			[
				'🔄 Bot started, LIVE trading',
				'💰 Balance: $303.66',
				'💵 Risk per trade: $15, in topic 110 $8',
				'📈 Open trades: LONG RIVERUSDT, SHORT ADAUSDT',
				'⏸ New trades are paused, /resume turns them on',
				'⚠️ Cannot open @forum/3: TIMEOUT'
			].join('\n')
		);
	});

	it('warns about live trades that paper mode does not watch', () => {
		const text = startMessage({
			dryRun: true,
			paused: false,
			risk: { ...risk, riskPerTradePct: 2 },
			open: [],
			unwatched: [{ side: 'LONG', symbol: 'RIVERUSDT' }],
			balance: null,
			problems: []
		});
		expect(text).toContain('Risk per trade: 2% of the balance');
		expect(text).toContain(
			'⚠️ Not watched, opened in live mode: LONG RIVERUSDT'
		);
	});

	it('is short when there is nothing to tell', () => {
		expect(
			startMessage({
				dryRun: true,
				paused: false,
				risk,
				open: [],
				unwatched: [],
				balance: null,
				problems: []
			})
		).toBe('🔄 Bot started\n💵 Risk per trade: $15');
	});

	it.each<[string, object, RegExp | null]>([
		['$150', { riskPerTradeUsd: 150 }, /\$150\.00.*50% of the balance/],
		['15%', { riskPerTradePct: 15 }, /\$45\.00.*15% of the balance/],
		['a topic', { riskByTopic: new Map([[110, 80]]) }, /\$80\.00.*27%/],
		['$30', { riskPerTradeUsd: 30 }, null]
	])('warns about a risk of %s with a balance of $300', (_, extra, warning) => {
		const text = startMessage({
			dryRun: false,
			paused: false,
			risk: { ...risk, ...extra },
			open: [],
			unwatched: [],
			balance: 300,
			problems: []
		});
		if (warning) expect(text).toMatch(warning);
		else expect(text).not.toContain('⚠️');
	});
});

/** Without tags, the spaces that keep the columns become normal ones */
const seen = (html: string) =>
	html
		.replace(/<[^>]+>/g, '')
		.replace(/\u00a0/g, ' ')
		.split('\n');

const BTC = { side: 'LONG', symbol: 'BTCUSDT', riskUsd: 15 };

describe('trade messages', () => {
	it('escapes html', () => {
		expect(esc('a < b & c')).toBe('a &lt; b &amp; c');
	});

	const open = {
		...BTC,
		leverage: 16,
		market: false,
		entry: 48958.3,
		stop: 48100,
		atStop: -14.88,
		qty: '0.0159',
		margin: 48.66,
		takes: [
			{ price: 49600, usd: 4.446 },
			{ price: 51100, usd: 16.492 }
		]
	};

	it('shows a waiting limit as a ladder of prices', () => {
		expect(seen(openMessage(open))).toEqual([
			'⏳ LONG BTC · x16 · waits for the entry',
			'',
			'🎯 51 100    +$16.49',
			'🎯 49 600    +$4.45',
			'🔵 48 958.3  entry',
			'🛑 48 100    −$14.88',
			'',
			'Both targets +$20.94 · 1.4R',
			'Size 0.0159 · margin $48.66 · risk $15.00'
		]);
	});

	it.each([
		['LONG', 'Buying'],
		['SHORT', 'Selling']
	])('is short while a %s market order is on its way', (side, word) => {
		expect(
			seen(openMessage({ ...open, side, market: true, note: 'a < b' }))
		).toEqual([
			`⏳ ${side} BTC · x16`,
			`${word} at market, about 48 958.3`,
			'Size 0.0159 · margin $48.66 · risk $15.00',
			'⚠️ a &lt; b'
		]);
	});

	it('gives prices to copy when the coin is opened by hand', () => {
		const text = openMessage({ ...open, market: true, manual: true });
		expect(text).toContain('✋ <b>LONG BTC</b> · x16 · open it by hand');
		expect(text).toContain('<code>48958.3</code>');
		expect(text).toMatch(/<code>51100<\/code>/);
		expect(text).toContain('does not allow this coin over the API');
	});

	it('puts the stop of a short on top', () => {
		const text = fillMessage({
			side: 'SHORT',
			symbol: '1000PEPEUSDT',
			leverage: 3,
			riskUsd: 32,
			entry: 0.002,
			stop: 0.00205,
			atStop: -31.94,
			takes: [{ price: 0.0019, usd: 64 }]
		});
		expect(seen(text)).toEqual([
			'🟢 SHORT 1000PEPE · x3',
			'',
			'🛑 0.00205  −$31.94',
			'🔵 0.002    entry',
			'🎯 0.0019   +$64.00',
			'',
			'At the target +$64.00 · 2R'
		]);
	});

	it('writes a tiny price without an exponent', () => {
		const text = fillMessage({
			...BTC,
			leverage: 1,
			entry: 0.00000012,
			stop: 0.0000001,
			atStop: -1,
			takes: []
		});
		expect(text).toContain('0.00000012');
		expect(text).toContain('⚠️ no takes placed');
	});

	const part = {
		...BTC,
		entry: 48958.3,
		closed: 0.0079,
		total: 0.0159,
		price: 49662.3,
		exact: true,
		partUsd: 4.938,
		realized: 4.938,
		earlier: [],
		stop: 49036.6,
		stopUsd: -0.001,
		takes: [{ price: 51100, usd: 16.492 }]
	};

	it('shows what was sold and what still waits', () => {
		expect(seen(partMessage(part))).toEqual([
			'🎯 LONG BTC · +$4.94',
			'',
			'🎯 51 100    +$16.49',
			'✅ 49 662.3  sold half',
			'🛡 49 036.6  stop, breakeven',
			'🔵 48 958.3  entry',
			'',
			'Already earned 0.33R after fees'
		]);
	});

	it('sums up a second part with the first', () => {
		const lines = seen(
			partMessage({
				...part,
				closed: 0.004,
				price: 50000,
				exact: false,
				partUsd: 3,
				realized: 7.938,
				earlier: [{ price: 49662.3, usd: 4.938 }],
				note: 'could not move the stop'
			})
		);
		expect(lines[0]).toBe('🎯 LONG BTC · +$3.00');
		expect(lines).toContain('✅ ~50 000   sold 25%');
		expect(lines).toContain('✅ 49 662.3  +$4.94');
		expect(lines.slice(-2)).toEqual([
			'Already earned +$7.94 · 0.53R after fees',
			'🛡 could not move the stop'
		]);
	});

	it('shows a part closed at a loss and the stop that still costs money', () => {
		const lines = seen(
			partMessage({
				...part,
				side: 'SHORT',
				partUsd: -3,
				realized: -3,
				stop: 49900,
				stopUsd: -8
			})
		);
		expect(lines[0]).toBe('🔻 SHORT BTC · −$3.00');
		expect(lines).toContain('🔻 49 662.3  closed half');
		expect(lines).toContain('🛑 49 900    stop, −$8.00');
		expect(lines.at(-1)).toBe('So far −0.2R after fees');
	});

	const close = {
		...BTC,
		entry: 48958.3,
		sales: [
			{ price: 49662.3, usd: 4.938 },
			{ price: 51100, usd: 16.492 }
		],
		total: 21.43,
		heldMs: 192 * 60000,
		exact: true
	};

	it('shows every sale and the result at the end', () => {
		expect(seen(closeMessage(close))).toEqual([
			'💰 LONG BTC · +$21.43',
			'',
			'✅ 51 100    +$16.49',
			'✅ 49 662.3  +$4.94',
			'🔵 48 958.3  entry',
			'',
			'Result 1.43R after fees · 3h 12m'
		]);
	});

	it('tells a stop at a loss from one at breakeven', () => {
		const lost = seen(
			closeMessage({
				...close,
				sales: [{ price: 48100, usd: -14.88 }],
				total: -14.88,
				heldMs: null
			})
		);
		expect(lost[0]).toBe('🩸 LONG BTC · −$14.88');
		expect(lost).toContain('🛑 48 100    −$14.88');
		expect(lost.at(-1)).toBe('Result −0.99R after fees');
		const even = seen(
			closeMessage({ ...close, sales: [{ price: 49036.6, usd: -0.001 }] })
		);
		expect(even).toContain('🛡 49 036.6  $0.00');
	});

	it('marks an estimate with ~', () => {
		const lines = seen(
			closeMessage({
				...close,
				sales: [{ price: 48100, usd: -14.88 }],
				total: -14.88,
				exact: false
			})
		);
		expect(lines[0]).toBe('🩸 LONG BTC · ~−$14.88');
		expect(lines).toContain('🛑 ~48 100   −$14.88');
		expect(lines.at(-1)).toMatch(/^Result ~−0\.99R/);
	});

	it('formats durations', () => {
		expect(duration(5 * 60000)).toBe('5m');
		expect(duration(26 * 3600000)).toBe('1d 2h');
	});

	it('marks paper trades on the first line', () => {
		expect(paperMark('<b>A</b>\nB', true)).toBe('<b>A</b> · <i>paper</i>\nB');
		expect(paperMark('A', false)).toBe('A');
	});
});
