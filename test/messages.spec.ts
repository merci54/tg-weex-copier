import { paperMark } from '../src/telegram/notifier.service';
import {
	bar,
	closeMessage,
	duration,
	esc,
	fillMessage,
	openMessage,
	partMessage,
	rr,
	startMessage,
	table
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

describe('trade messages', () => {
	it('counts R:R to a target', () => {
		expect(rr(100, 95, 110)).toBe(2);
		expect(rr(100, 105, 90)).toBe(2);
	});

	it('aligns table columns inside a pre block', () => {
		expect(
			table([
				['Stop', 46700, '-2.10%'],
				['TP1', 48700, '1.0R']
			])
		).toBe('<pre>Stop  46700  -2.10%\nTP1   48700  1.0R</pre>');
	});

	it('escapes html', () => {
		expect(esc('a < b & c')).toBe('a &lt; b &amp; c');
	});

	it('shows R:R for every target on open', () => {
		const text = openMessage({
			side: 'LONG',
			symbol: 'BTCUSDT',
			leverage: 5,
			market: true,
			entry: 47700,
			stop: 46700,
			qty: '0.027',
			riskUsd: 30,
			margin: 257.58,
			targets: [48700, 49700, 50700]
		});
		expect(text).toContain('<b>OPEN · LONG BTCUSDT</b>  x5');
		expect(text).toMatch(/Stop\s+46700\s+-2\.10%/);
		expect(text).toMatch(/Size\s+0\.027\s+≈ \$1,287\.90/);
		expect(text).toMatch(/TP3\s+50700\s+3\.0R/);
	});

	it('shows R:R and size of placed takes on fill', () => {
		const text = fillMessage({
			side: 'SHORT',
			symbol: 'ETHUSDT',
			entry: 2000,
			qty: '0.6',
			stop: 2050,
			atStop: -31.94,
			takes: [{ qty: '0.3', price: 1900 }]
		});
		expect(text).toMatch(/Stop\s+2050\s+\+2\.50%\s+−\$31\.94/);
		expect(text).toMatch(/TP1\s+1900\s+2\.0R\s+0\.3/);
	});

	it('says how much of the position was closed and what is left', () => {
		const text = partMessage({
			side: 'LONG',
			symbol: 'BTCUSDT',
			closed: 0.01,
			total: 0.027,
			left: 0.017,
			price: 48700,
			partPnl: 10,
			realized: 10,
			riskUsd: 30,
			note: 'stop moved to breakeven 47788.7'
		});
		expect(text).toContain('PARTIAL · LONG BTCUSDT');
		expect(text).toMatch(/Closed\s+0\.01 of 0\.027\s+37%/);
		expect(text).toMatch(/Part\s+\+\$10\.00\s+\+0\.33R/);
		expect(text).toContain('▰▰▰▰▰▰▱▱▱▱ 63% still open');
		expect(text).toMatch(/Price\s+~48700/);
		expect(
			partMessage({
				side: 'LONG',
				symbol: 'BTCUSDT',
				closed: 0.01,
				total: 0.027,
				left: 0.017,
				price: 48700,
				exact: true,
				partPnl: 10,
				realized: 10,
				riskUsd: 30
			})
		).toMatch(/Price\s+48700/);
		expect(text).toContain('🛡 stop moved to breakeven');
	});

	it('marks the whole position as closed', () => {
		const text = closeMessage({
			side: 'LONG',
			symbol: 'BTCUSDT',
			entry: 47712.4,
			exit: 46700,
			total: -30,
			riskUsd: 30,
			heldMs: 95 * 60000,
			exact: true
		});
		expect(text).toContain('🩸 <b>CLOSED · LONG BTCUSDT</b>  whole position');
		expect(text).toMatch(/Result\s+−\$30\.00\s+-1\.00R/);
		expect(text).toMatch(/Held\s+1h 35m/);
	});

	it('shows the exit without ~ when it comes from real fills', () => {
		const base = {
			side: 'LONG',
			symbol: 'BTCUSDT',
			entry: 100,
			exit: 95.5,
			total: -10,
			riskUsd: 10,
			heldMs: null
		};
		expect(closeMessage(base)).toMatch(/Exit\s+~95\.5/);
		expect(closeMessage(base)).toMatch(/Result\s+~−\$10\.00/);
		const exact = closeMessage({ ...base, exact: true });
		expect(exact).toMatch(/Exit\s+95\.5/);
		expect(exact).toMatch(/Result\s+−\$10\.00/);
		expect(exact).not.toContain('average');
		expect(closeMessage({ ...base, exact: true, parts: 3 })).toMatch(
			/Exit\s+95\.5\s+average/
		);
	});

	it('formats durations and bars', () => {
		expect(duration(5 * 60000)).toBe('5m');
		expect(duration(26 * 3600000)).toBe('1d 2h');
		expect(bar(0, 1)).toBe('▱'.repeat(10));
	});

	it('marks paper trades on the first line', () => {
		expect(paperMark('<b>A</b>\nB', true)).toBe('<b>A</b> · <i>paper</i>\nB');
		expect(paperMark('A', false)).toBe('A');
	});
});
