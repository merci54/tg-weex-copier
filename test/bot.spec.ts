import { chunks } from '../src/telegram/bot.api';
import {
	formatLast,
	formatOpen,
	formatSummary,
	money,
	unrealized
} from '../src/telegram/bot.format';
import { commandOf } from '../src/telegram/bot.service';
import { summarize } from '../src/trading/stats';

describe('bot commands', () => {
	it.each([
		['/start', 'help'],
		['/stats', 'stats'],
		['/open@copier_bot', 'open'],
		['📈 Открытые', 'open'],
		['⚙️ Статус', 'status'],
		['/pause', 'pause']
	])('reads %s', (text, command) => {
		expect(commandOf(text)).toBe(command);
	});

	it('ignores other text', () => {
		expect(commandOf('привет')).toBeNull();
		expect(commandOf('/drop')).toBeNull();
	});
});

describe('summarize', () => {
	it('counts wins, pnl and R', () => {
		const summary = summarize([
			{ pnl: 60, r: 2 },
			{ pnl: -30, r: -1 },
			{ pnl: 15, r: 0.5 }
		]);
		expect(summary).toMatchObject({
			closed: 3,
			wins: 2,
			losses: 1,
			pnl: 45,
			best: 60,
			worst: -30
		});
		expect(summary.avgR).toBeCloseTo(0.5);
	});

	it('handles no trades', () => {
		expect(formatSummary('📊', summarize([]))).toContain('нет');
	});
});

describe('formatting', () => {
	const item = {
		id: 1,
		symbol: 'ETHUSDT',
		side: 'SHORT',
		status: 'OPEN',
		leverage: 5,
		entry: 2000,
		stop: 2050,
		qty: 0.6,
		remainingQty: 0.6,
		riskUsd: 30,
		price: 1950,
		openedAt: null
	};

	it('signs money', () => {
		expect(money(12.5)).toBe('+$12.50');
		expect(money(-3)).toBe('−$3.00');
		expect(money(0)).toBe('$0.00');
	});

	it('counts unrealized pnl for a short', () => {
		expect(unrealized(item)).toBeCloseTo(30);
	});

	it('skips pnl while the entry is pending', () => {
		expect(unrealized({ ...item, status: 'PENDING' })).toBeNull();
	});

	it('shows open positions in R', () => {
		const text = formatOpen([item]);
		expect(text).toContain('SHORT ETHUSDT x5');
		expect(text).toContain('+$30.00 (1.00R)');
	});

	it('lists closed trades', () => {
		const text = formatLast([
			{ symbol: 'BTCUSDT', side: 'LONG', pnl: -30, r: -1, closedAt: null }
		]);
		expect(text).toContain('❌ LONG BTCUSDT: −$30.00 (-1.00R)');
	});

	it('splits long messages by lines', () => {
		const parts = chunks(['a'.repeat(30), 'b'.repeat(30)].join('\n'), 40);
		expect(parts).toEqual(['a'.repeat(30), 'b'.repeat(30)]);
	});
});
