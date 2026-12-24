import { BotError, chunks } from '../src/telegram/bot.api';
import {
	formatLast,
	formatOpen,
	formatStatus,
	formatStats,
	unrealized
} from '../src/telegram/bot.format';
import { money } from '../src/common/look';
import { BotService, commandOf } from '../src/telegram/bot.service';
import { summarize } from '../src/trading/stats';
import { desk, skipWaits } from './harness';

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
				send: async (_chat: string, text: string, extra: object) => {
					expect(extra).toMatchObject({ parse_mode: 'HTML' });
					sent.push(text);
				}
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
		expect(text).toMatch(/пауз.*RIVER, ADA.*ещё могут/is);
	});

	it('is short when no limit waits', async () => {
		expect(await pause([])).not.toMatch(/лимит/i);
	});
});

describe('/open', () => {
	it('gives every trade its waiting takes and what they bring', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		await t.tick();
		t.price('RIVER', 1.1);
		await t.tick();
		t.price('ADA', 1);
		await t.signal({
			symbol: 'ADA',
			entry: 0.9,
			stop: 0.8,
			targets: [1.1, 1.2]
		});
		const sent: string[] = [];
		const none = {} as never;
		const service = new BotService(
			{ dryRun: false, risk: { feeRate: 0.0008 } } as never,
			t.prisma as never,
			{
				ownerId: '5',
				send: async (_chat: string, text: string) => void sent.push(text)
			} as never,
			none,
			none,
			none,
			t.exchange as never,
			none
		);
		await (service as any).handle({
			from: { id: 5 },
			chat: { id: 5 },
			text: '/open'
		});
		const text = seen(sent.join()).join('\n');
		expect(text).toMatch(
			/🎯 LONG RIVER[^]*🎯 1\.3\s+\+\$8\.80\n🎯 1\.2\s+\+\$5\.87\n📍 1\.1\s[^]*безубыток[^]*Уже взято \+\$3\.87/
		);
		expect(text).toMatch(/⏳ LONG ADA[^]*🎯 1\.2\s+\+\$[^]*🎯 1\.1\s+\+\$/);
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
});

/** Without tags, the spaces that keep the columns become normal ones */
const seen = (html: string) =>
	html
		.replace(/<[^>]+>/g, '')
		.replace(/\u00a0/g, ' ')
		.split('\n');

describe('formatting', () => {
	const item = {
		symbol: 'ETHUSDT',
		side: 'SHORT' as const,
		status: 'OPEN',
		leverage: 5,
		entry: 2000,
		stop: 2050,
		stopUsd: -31.94,
		qty: 0.6,
		remainingQty: 0.6,
		riskUsd: 30,
		price: 1950,
		realizedUsd: 0,
		takes: [
			{ price: 1900, usd: 29.1 },
			{ price: 1800, usd: 59.2 }
		]
	};

	const status = {
		dryRun: false,
		paused: false,
		telegram: true,
		balance: { total: 303.66, available: 284.55 },
		open: 1,
		maxOpen: 6,
		riskUsd: 15,
		riskPct: 0,
		riskByTopic: [[110, 8]] as [number, number][],
		lossToday: 0,
		lossLimit: 300,
		maxLeverage: 50
	};

	it('shows the status with the numbers in one column', () => {
		expect(seen(formatStatus(status))).toEqual([
			'▶️ Бот торгует · реальные деньги',
			'',
			'💰 $303.66  баланс',
			'🔓 $284.55  свободно',
			'📈 1 из 6   сделок открыто',
			'📉 $0.00    убыток за сегодня, лимит $300',
			'',
			'🎲 $15      риск на сделку',
			'🎲 $8       риск в ветке 110',
			'⚡ x50      плечо не выше',
			'',
			'✅ Telegram подключён'
		]);
	});

	it('names what does not work', () => {
		const text = formatStatus({
			...status,
			dryRun: true,
			paused: true,
			riskPct: 2,
			balance: null,
			telegram: false,
			problems: ['topic 86 of <Forum> can not be read']
		});
		expect(seen(text)[0]).toBe('⏸ Бот на паузе · бумажные сделки');
		expect(seen(text)).toContain('💰 —       баланс');
		expect(seen(text)).toContain('🎲 2%      риск на сделку, от баланса');
		expect(text).toContain('❌ Telegram не подключён');
		expect(text).toContain('⚠️ topic 86 of &lt;Forum&gt; can not be read');
		expect(text).not.toContain('свободно');
	});

	it('shows the statistics by period and by topic', () => {
		const none = summarize([]);
		const all = summarize([
			{ pnl: 0.73, r: 0.0725 },
			{ pnl: -10.87, r: -1.0875 }
		]);
		const row = {
			id: 1,
			title: 'A & B',
			topic: 110 as number | null,
			signals: 5,
			skipped: 3,
			closed: 1,
			wins: 0,
			pnl_usd: -10.87,
			avg_r: -1.09,
			winRate: 0
		};
		const text = formatStats(
			[
				['📅', 'Сегодня', none],
				['🗓', '7 дней', all]
			],
			[
				{ ...row, topic: null, closed: 0, pnl_usd: 0 },
				{ ...row, topic: 2, wins: 1, pnl_usd: 0.73, winRate: 1 },
				row
			]
		);
		expect(text).toContain('📡 <b>A &amp; B</b>');
		expect(seen(text)).toEqual([
			'📅 Сегодня · сделок нет',
			'',
			'🗓 7 дней · −$10.14',
			'✅ 1 · ❌ 1 · винрейт 50%',
			'В среднем −0.51R на сделку',
			'Лучшая +$0.73, худшая −$10.87',
			'',
			'📡 A &amp; B',
			'▫️ $0.00    без ветки · сигналов 5, закрыто 0',
			'✅ +$0.73   ветка 2 · сигналов 5, закрыто 1, винрейт 100%',
			'❌ −$10.87  ветка 110 · сигналов 5, закрыто 1, винрейт 0%'
		]);
	});

	it('lists closed trades in local time and names the zone', () => {
		const closedAt = new Date(2026, 11, 24, 0, 30);
		const lines = seen(
			formatLast([
				{ symbol: 'BTCUSDT', side: 'LONG', pnl: -30, r: -1, closedAt },
				{
					symbol: 'ADAUSDT',
					side: 'SHORT',
					pnl: 0.73,
					r: 0.0725,
					closedAt: null
				}
			])
		);
		const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		expect(lines).toEqual([
			'📜 Последние сделки',
			'',
			'❌ −$30.00  LONG BTC · −1R · 24.12, 00:30',
			'✅ +$0.73   SHORT ADA · 0.07R',
			'',
			`Время: ${zone}`
		]);
		expect(formatLast([])).toBe('📜 Закрытых сделок пока нет');
	});

	it('shows an open trade as a ladder with the price now', () => {
		expect(seen(formatOpen([item]))).toEqual([
			'📈 Открыто: 1 · сейчас +$30.00',
			'',
			'🟢 SHORT ETH · x5',
			'🛑 2 050  стоп, −$31.94',
			'🔵 2 000  вход',
			'📍 1 950  сейчас, +$30.00',
			'🎯 1 900  +$29.10',
			'🎯 1 800  +$59.20'
		]);
		expect(formatOpen([])).toBe('📈 Открытых сделок нет');
	});

	it('shows what an open trade has taken already', () => {
		const lines = seen(
			formatOpen([
				{
					...item,
					status: 'TP1_HIT',
					remainingQty: 0.3,
					realizedUsd: 8.66,
					stop: 1996,
					stopUsd: 0.01,
					takes: item.takes.slice(1)
				}
			])
		);
		expect(lines[2]).toBe('🎯 SHORT ETH · x5 · осталось 50%');
		expect(lines).toContain('🛡 1 996  стоп, безубыток');
		expect(lines.at(-1)).toBe('Уже взято +$8.66 · 0.29R');
	});

	it('shows a waiting limit without a result', () => {
		const lines = seen(formatOpen([{ ...item, status: 'PENDING' }]));
		expect(lines[0]).toBe('📈 Открыто: 1');
		expect(lines[2]).toBe('⏳ SHORT ETH · x5 · ждёт вход');
		expect(lines).toContain('📍 1 950  сейчас');
	});

	it('manages without a price', () => {
		const lines = seen(formatOpen([{ ...item, price: null }]));
		expect(lines.at(-1)).toBe('⚠️ текущая цена не прочитана');
		expect(lines.join()).not.toContain('📍');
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

	it('splits long messages by lines', () => {
		const parts = chunks(['a'.repeat(30), 'b'.repeat(30)].join('\n'), 40);
		expect(parts).toEqual(['a'.repeat(30), 'b'.repeat(30)]);
	});
});
