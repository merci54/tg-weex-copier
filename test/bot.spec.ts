import { BotError, chunks } from '../src/telegram/bot.api';
import {
	formatChannels,
	formatLast,
	formatOpen,
	formatStatus,
	formatSummary,
	money,
	unrealized
} from '../src/telegram/bot.format';
import { BotService, commandOf } from '../src/telegram/bot.service';
import { summarize } from '../src/trading/stats';
import { skipWaits } from './harness';

describe('BotService', () => {
	afterEach(() => jest.restoreAllMocks());

	async function poll(answers: (Error | [])[]) {
		skipWaits();
		const alerts: string[] = [];
		const bot = {
			enabled: true,
			call: async (method: string) => {
				if (method !== 'getUpdates') return { username: 'copier' };
				const answer = answers.shift();
				if (!answers.length) service.onApplicationShutdown();
				if (answer instanceof Error) throw answer;
				return answer;
			}
		};
		const none = {} as never;
		const service = new BotService(
			none,
			none,
			bot as never,
			none,
			none,
			none,
			none,
			{ alert: async (_: string, text: string) => alerts.push(text) } as never
		);
		await (service as any).poll();
		return alerts;
	}

	it('tells when another copy of the bot takes the commands', async () => {
		const taken = new BotError('Conflict: terminated by other getUpdates', 409);
		expect(await poll([taken, taken, taken, []])).toEqual([
			expect.stringMatching(/another copy/i)
		]);
	});

	it('does not mind one conflict right after a restart', async () => {
		const taken = new BotError('Conflict: terminated by other getUpdates', 409);
		expect(await poll([taken, [], taken, [], taken, []])).toEqual([]);
	});
});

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

describe('/pause', () => {
	const pause = async (limits: string[]) => {
		const sent: string[] = [];
		const setPaused = jest.fn(async () => undefined);
		const none = {} as never;
		const service = new BotService(
			none,
			none,
			{
				ownerId: '5',
				send: async (_chat: string, text: string) => void sent.push(text)
			} as never,
			none,
			{ setPaused } as never,
			{ waitingLimits: async () => limits } as never,
			none,
			none
		);
		await (service as any).handle({
			from: { id: 5 },
			chat: { id: 5 },
			text: '/pause'
		});
		expect(setPaused).toHaveBeenCalledWith(true);
		return sent.join();
	};

	it('names the limits that can still open a trade', async () => {
		const text = await pause(['RIVERUSDT', 'ADAUSDT']);
		expect(text).toMatch(/Пауза.*RIVERUSDT, ADAUSDT.*ещё могут/s);
	});

	it('is short when no limit waits', async () => {
		expect(await pause([])).not.toMatch(/лимит/i);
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
		realizedUsd: 0,
		openedAt: null
	};

	const status = {
		dryRun: false,
		paused: false,
		exchange: 'weex',
		telegram: true,
		balance: { total: 303.66, available: 284.55 },
		open: 1,
		maxOpen: 6,
		riskUsd: 15,
		riskPct: 0,
		lossToday: 0,
		lossLimit: 300,
		maxLeverage: 50
	};

	it('shows the whole balance and what is free', () => {
		expect(formatStatus(status)).toContain('Баланс: $303.66, свободно $284.55');
		expect(formatStatus({ ...status, balance: null })).toContain('Баланс: —');
	});

	it('names what does not work in Telegram', () => {
		const problems = ['topic 86 of Forum can not be read'];
		expect(formatStatus({ ...status, problems })).toContain(
			'⚠️ topic 86 of Forum can not be read'
		);
	});

	it('shows every topic of a channel apart', () => {
		const row = {
			id: 1,
			title: 'Forum',
			topic: 110,
			signals: 5,
			skipped: 3,
			closed: 2,
			wins: 1,
			pnl_usd: -3.47,
			avg_r: -0.4,
			winRate: 0.5
		};
		expect(formatChannels([row, { ...row, topic: null }])).toBe(
			[
				'📡 По каналам',
				'Forum, ветка 110: сигналов 5, пропущено 3, закрыто 2, винрейт 50%, PnL −$3.47',
				'Forum: сигналов 5, пропущено 3, закрыто 2, винрейт 50%, PnL −$3.47'
			].join('\n')
		);
	});

	it('shows when a trade closed in local time and names the zone', () => {
		const closedAt = new Date(2026, 11, 24, 0, 30);
		const text = formatLast([
			{ symbol: 'X', side: 'LONG', pnl: 1, r: 1, closedAt }
		]);
		expect(text).toContain('24.12, 00:30');
		expect(text.split('\n')[0]).toContain(
			Intl.DateTimeFormat().resolvedOptions().timeZone
		);
	});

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

	it('shows what an open trade has taken already', () => {
		const text = formatOpen([
			{ ...item, remainingQty: 0.3, realizedUsd: 8.66 }
		]);
		expect(text).toContain('осталось 50%');
		expect(text).toContain('зафиксировано +$8.66');
		expect(formatOpen([item])).not.toContain('зафиксировано');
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
