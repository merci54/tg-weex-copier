import {
	closeMessage,
	duration,
	fillMessage,
	openMessage,
	partMessage,
	rr
} from '../src/trading/messages';

describe('trade messages', () => {
	it('counts R:R to a target', () => {
		expect(rr(100, 95, 110)).toBe(2);
		expect(rr(100, 105, 90)).toBe(2);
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
		expect(text).toContain('OPEN LONG BTCUSDT x5');
		expect(text).toContain('stop 46700 (-2.10%)');
		expect(text).toContain('48700 (1.0R) / 49700 (2.0R) / 50700 (3.0R)');
	});

	it('shows R:R of placed takes on fill', () => {
		const text = fillMessage({
			side: 'SHORT',
			symbol: 'ETHUSDT',
			entry: 2000,
			qty: '0.6',
			stop: 2050,
			takes: [{ qty: '0.3', price: 1900 }]
		});
		expect(text).toContain('stop 2050 (+2.50%)');
		expect(text).toContain('0.3 @ 1900 (2.0R)');
	});

	it('says how much of the position was closed and what is left', () => {
		const text = partMessage({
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
		expect(text).toContain('PARTIAL BTCUSDT: closed 0.01 of 0.027 (37%)');
		expect(text).toContain('this part +$10.00 (+0.33R)');
		expect(text).toContain('left 0.017 (63%)');
		expect(text).toContain('stop moved to breakeven');
	});

	it('marks the whole position as closed', () => {
		const text = closeMessage({
			side: 'LONG',
			symbol: 'BTCUSDT',
			entry: 47712.4,
			exit: 46700,
			total: -30,
			riskUsd: 30,
			heldMs: 95 * 60000
		});
		expect(text).toContain(
			'🩸 CLOSED LONG BTCUSDT, whole position: −$30.00 (-1.00R)'
		);
		expect(text).toContain('held 1h 35m');
	});

	it('formats durations', () => {
		expect(duration(5 * 60000)).toBe('5m');
		expect(duration(26 * 3600000)).toBe('1d 2h');
	});
});
