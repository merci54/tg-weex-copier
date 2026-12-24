import { PositionsController } from '../src/api/positions.controller';
import { TradingLock } from '../src/common/serial';
import { WeexError } from '../src/exchange/weex.client';
import { parseMessage } from '../src/parser/signal.parser';
import { BY_HAND } from '../src/trading/trading.constants';
import { desk, skipWaits } from './harness';

describe('a trade of the channel', () => {
	it('goes the way the author led it', async () => {
		const t = await desk({ maxOpenPositions: 6 });
		const say = async (id: number | null, text: string) => {
			const read = parseMessage(text);
			if (read.kind === 'signal') return t.signal(read);
			if (read.kind === 'update') await t.update(id, read);
			await t.tick();
		};
		const held = async () =>
			(await t.exchange.position('EVAAUSDT', 'LONG'))!.size;
		t.price('EVAA', 1.08);
		const id = (await say(
			null,
			'EVAA LONG⬆️\n🔴Вход: рынок\n❌Стоп: 0.945\n✅Цели: 1.4; 2.54; 3.85'
		)) as number;
		await t.tick();
		const all = await held();
		expect(t.takes().map(([price]) => price)).toEqual([1.4, 2.54, 3.85]);
		expect(all * (1.08 - 0.945 + 2.025 * 0.0008)).toBeCloseTo(10, 0);

		t.price('EVAA', 1.15);
		await say(id, 'Часть прикрыл');
		expect((await held()) / all).toBeCloseTo(0.6, 1);

		await say(id, 'Стоп на 1.016');
		expect(t.stops()).toMatchObject([{ trigger: 1.016 }]);

		await say(id, 'Стоп в бу');
		expect(t.stops()[0].trigger).toBeGreaterThan(1.08);

		// Only Claude reads a command in "стоп в бу, можно еще часть фикс"
		await t.update(id, { partial: true });
		await t.tick();
		const rest = await held();
		expect(rest / all).toBeGreaterThan(0.2);
		expect(rest / all).toBeLessThan(0.4);
		const takes = t.takes().reduce((sum, [, qty]) => sum + qty, 0);
		expect(takes).toBeCloseTo(rest);

		t.price('EVAA', 1.08);
		await t.tick();
		await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(Number(t.position().pnlUsd)).toBeGreaterThan(0);
		expect(t.sent.filter(text => /^(❌|🚨|⚠️)/u.test(text))).toEqual([]);
	});
});

describe('TradingService', () => {
	beforeEach(() => void skipWaits());
	afterEach(() => jest.restoreAllMocks());

	async function opened() {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		await t.tick();
		return t;
	}

	describe('does not open', () => {
		const LOST = {
			status: 'CLOSED',
			pnlUsd: -100,
			closedAt: new Date(),
			dryRun: false
		};
		const OTHER = { status: 'OPEN', symbol: 'ETHUSDT', dryRun: false };

		it.each<[string, RegExp, object, object[]?, object?]>([
			['an old signal', /6\.0 min old/, { ageMin: 6, completedMin: 6 }],
			['a stop that is too far', /stop distance 20/, { stop: 0.8 }],
			['a coin WEEX does not have', /not traded on WEEX/, { symbol: 'NOPE' }],
			['more trades than allowed', /already 5 open/, {}, Array(5).fill(OTHER)],
			['after the loss of the day', /loss limit.*\$100/, {}, [LOST]],
			['the same coin twice', /open/, {}, [{ ...OTHER, symbol: 'RIVERUSDT' }]],
			[
				'less than one lot',
				/smallest order.*0\.1.*\$0\.01 at the stop.*risk is \$0\.005/,
				{},
				[],
				{ riskPerTradeUsd: 0.005 }
			],
			[
				'what it has no money for',
				/Not enough/,
				{},
				[],
				{ riskPerTradeUsd: 2000 }
			]
		])('%s', async (_, why, signal, positions = [], risk = {}) => {
			const t = await desk(risk);
			t.price('RIVER', 1);
			for (const data of positions) await t.prisma.position.create({ data });
			await t.signal(signal);
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).toBeNull();
			expect(t.prisma.signal.rows[0]).toMatchObject({ status: 'SKIPPED' });
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(why);
		});

		it('a share of an empty balance', async () => {
			const t = await desk({ riskPerTradePct: 1 });
			t.price('RIVER', 1);
			jest
				.spyOn(t.exchange, 'balance')
				.mockResolvedValue({ total: 0, available: 0 });
			await t.signal();
			expect(t.sent).toEqual([expect.stringMatching(/no balance to risk/)]);
		});

		it('more than WEEX takes in one order', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			const info = (await t.exchange.symbolInfo('RIVERUSDT'))!;
			jest
				.spyOn(t.exchange, 'symbolInfo')
				.mockResolvedValue({ ...info, maxQty: 50 });
			await t.signal();
			expect(t.prisma.position.rows).toEqual([]);
			expect(t.sent[0]).toMatch(/98\.5.*WEEX.*50/);
		});

		it('anything while it is paused', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			Object.assign(t.trading, { settings: { isPaused: async () => true } });
			await t.signal();
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).toBeNull();
			expect(t.sent[0]).toMatch(/paused/);
		});
	});

	it.each([
		['', false],
		[', even one the owner holds', true]
	])(
		'only shows how to open a coin WEEX blocks over the API%s',
		async (_, held) => {
			const t = await desk();
			t.price('EDGE', 1);
			const info = await t.exchange.symbolInfo('EDGEUSDT');
			if (held) {
				await t.exchange.placeEntry({
					symbol: 'EDGEUSDT',
					side: 'LONG',
					qty: '5',
					type: 'MARKET',
					stopPrice: '0.5',
					clientOrderId: 'by-hand'
				});
			}
			jest.spyOn(t.exchange, 'symbolInfo').mockResolvedValue(null);
			jest
				.spyOn(t.exchange, 'manualInfo')
				.mockImplementation(async symbol =>
					symbol === 'EDGEUSDT' ? info : null
				);
			const place = jest.spyOn(t.exchange, 'placeEntry');
			await t.signal({ symbol: 'EDGE' });
			expect(place).not.toHaveBeenCalled();
			expect(t.prisma.position.rows).toEqual([]);
			expect(t.prisma.signal.rows[0]).toMatchObject({
				status: 'SKIPPED',
				skipReason: BY_HAND
			});
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/LONG EDGE.*open it by hand.*0\.9/s);
		}
	);

	it('shows a limit with the money of every take and of the stop', async () => {
		const t = await desk();
		t.price('RIVER', 1.1);
		await t.signal({ entry: 1, targets: [1.2, 1.3] });
		const text = t.sent.at(-1)!;
		// 98.5 coins in halves, less the fees of both sides
		expect(text).toMatch(/🎯 <code>1\.2\s*<\/code>\s+\+\$9\./);
		expect(text).toMatch(/🎯 <code>1\.3\s*<\/code>\s+\+\$14\./);
		expect(text).toMatch(/🛑 <code>0\.9\s*<\/code>\s+−\$(9\.9|10\.0)/);
		expect(text).toContain('waits for the entry');
	});

	it('enters by market without a price', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		const place = jest.spyOn(t.exchange, 'placeEntry');
		await t.signal();
		expect(place.mock.calls[0]![0]).toMatchObject({
			type: 'MARKET',
			price: undefined
		});
		expect(t.position().entryPrice).toBeNull();
		expect(t.orders('ENTRY')[0]!.price).toBeNull();
	});

	it('risks what the topic allows', async () => {
		const loss = async (topic: number) => {
			const t = await desk({ riskByTopic: new Map([[110, 4]]) });
			t.price('RIVER', 1);
			await t.signal({ topic });
			const { size } = (await t.exchange.position('RIVERUSDT', 'LONG'))!;
			// The way to the stop and the fees of both orders
			return size * (0.1 + 1.9 * 0.0008);
		};
		expect(await loss(2)).toBeCloseTo(10, 1);
		expect(await loss(110)).toBeCloseTo(4, 1);
	});

	it('waits with a limit when the price is away from the entry', async () => {
		const t = await desk();
		t.price('RIVER', 1.05);
		const place = jest.spyOn(t.exchange, 'placeEntry');
		await t.signal({ entry: 1 });
		expect(place.mock.calls[0]![0]).toMatchObject({
			type: 'LIMIT',
			price: '1',
			stopPrice: '0.9'
		});
		expect(t.orders('ENTRY')[0]!.price).toBe(1);
		expect(await t.exchange.position('RIVERUSDT', 'LONG')).toBeNull();
	});

	it('knows which limits can still open a trade during a pause', async () => {
		const t = await desk();
		t.price('RIVER', 1.05);
		await t.signal({ entry: 1 });
		expect(await t.trading.waitingLimits()).toEqual(['RIVERUSDT']);
		t.price('RIVER', 1);
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(await t.trading.waitingLimits()).toEqual([]);
	});

	it('does not count a market entry as a waiting limit', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		expect(t.position().status).toBe('PENDING');
		expect(await t.trading.waitingLimits()).toEqual([]);
	});

	it('does not touch a coin that is already held by hand on WEEX', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.exchange.placeEntry({
			symbol: 'RIVERUSDT',
			side: 'LONG',
			qty: '50',
			type: 'MARKET',
			stopPrice: '0.5',
			clientOrderId: 'by-hand'
		});
		const leverage = jest.spyOn(t.exchange, 'setLeverage');
		await t.signal();
		expect(t.prisma.signal.rows[0]!.status).toBe('SKIPPED');
		expect(leverage).not.toHaveBeenCalled();
		expect((await t.exchange.position('RIVERUSDT', 'LONG'))?.size).toBe(50);
	});

	it('moves the stop although the partial close failed', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		await t.tick();
		t.price('RIVER', 1.05);
		jest
			.spyOn(t.exchange, 'closePosition')
			.mockRejectedValue(new Error('WEEX is busy'));
		await t.update(1, { action: 'BREAKEVEN', partial: true });
		expect(t.stops()[0].trigger).toBeGreaterThan(1);
		expect(t.sent.some(text => text.includes('WEEX is busy'))).toBe(true);
	});

	it('does not speak of a resting order when only the leverage call failed', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		jest
			.spyOn(t.exchange, 'setLeverage')
			.mockRejectedValue(new Error('leverage refused'));
		await t.signal();
		expect(t.prisma.signal.rows[0]!.status).toBe('FAILED');
		expect(t.sent.some(text => /resting entry/.test(text))).toBe(false);
	});

	it('keeps managing a trade whose entry call timed out after WEEX took it', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		const place = t.exchange.placeEntry.bind(t.exchange);
		jest.spyOn(t.exchange, 'placeEntry').mockImplementationOnce(async order => {
			await place(order);
			throw new Error('The operation was aborted due to timeout');
		});
		await t.signal();
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.takes()).toHaveLength(3);
	});

	it('closes a part by the size on WEEX when a take filled a moment ago', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		await t.tick();
		const qty = Number(t.position().qty);
		t.price('RIVER', 1.1);
		await t.exchange.position('RIVERUSDT', 'LONG');
		t.price('RIVER', 1.12);
		await t.update(1, { partial: true });
		const left = (await t.exchange.position('RIVERUSDT', 'LONG'))!.size;
		expect(left / qty).toBeCloseTo(0.3, 1);
	});

	describe('an entry that failed', () => {
		it('is closed as failed when WEEX refused it', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			jest
				.spyOn(t.exchange, 'placeEntry')
				.mockRejectedValue(new WeexError(-3007, 'max order quantity', 'order'));
			await t.signal();
			expect(t.position().status).toBe('FAILED');
			expect(t.prisma.signal.rows[0]!.status).toBe('FAILED');
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toContain('max order quantity');
		});

		it('is looked for on WEEX before it is called failed', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			jest
				.spyOn(t.exchange, 'placeEntry')
				.mockRejectedValue(new Error('timeout'));
			await t.signal();
			await t.tick();
			expect(t.position().status).toBe('PENDING');
			t.position().createdAt = new Date(Date.now() - 3 * 60_000);
			await t.update(1, { action: 'CLOSE' });
			await t.tick();
			expect(t.position().status).toBe('FAILED');
			expect(t.prisma.signal.rows[0]!.status).toBe('FAILED');
			const rows = t.prisma.order.rows as { status: string }[];
			expect(rows.map(row => row.status)).toEqual(['CANCELED', 'CANCELED']);
		});
	});

	describe('when the author closes', () => {
		it('closes later when WEEX refused the first time', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			await t.update(1, { action: 'CLOSE' });
			expect(t.sent.at(-1)).toContain('WEEX is busy');
			await t.tick();
			await t.tick();
			expect(t.position().status).toBe('CLOSED');
			expect(t.orders('CLOSE')).toHaveLength(1);
		});

		it('closes later when WEEX once did not show the position', async () => {
			const t = await opened();
			jest.spyOn(t.exchange, 'position').mockResolvedValueOnce(null);
			await t.update(1, { action: 'CLOSE' });
			await t.tick();
			await t.tick();
			expect(t.position().status).toBe('CLOSED');
		});

		it('books the exact result of an entry that filled a moment ago', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			await t.signal();
			t.price('RIVER', 0.98);
			await t.update(1, { action: 'CLOSE' });
			await t.tick();
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).toBeNull();
			expect(t.orders('TAKE_PROFIT')).toHaveLength(0);
			expect(t.sent.join('\n')).not.toContain('🟢');
			await t.tick();
			const { qty, pnlUsd, status } = t.position();
			expect(status).toBe('CLOSED');
			expect(Number(pnlUsd)).toBeCloseTo(
				-0.02 * Number(qty) - 0.0008 * 1.98 * Number(qty)
			);
			expect(t.stops()).toHaveLength(0);
		});

		it('closes once when the author says it twice', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			await t.update(1, { action: 'CLOSE' });
			await t.update(1, { action: 'CLOSE' });
			expect(t.sent.at(-1)).toMatch(/already in progress/);
			expect(t.orders('CLOSE')).toHaveLength(1);
			await t.tick();
			await t.tick();
			expect(t.position().status).toBe('CLOSED');
		});

		it.each([
			['a part', { action: 'PARTIAL' as const, partial: true }],
			['the stop to breakeven', { action: 'BREAKEVEN' as const }],
			['a stop at the entry', { action: 'MOVE_STOP' as const, price: 1 }],
			['a stop in profit', { action: 'MOVE_STOP' as const, price: 1.05 }]
		])('cancels a waiting limit after %s', async (_, update) => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			await t.update(1, update);
			expect(t.sent.at(-1)).toMatch(/late to enter, cancelling the entry/);
			await t.tick();
			expect(t.position().status).toBe('CANCELLED');
			expect(t.sent.at(-1)).toMatch(/entry cancelled, nothing was filled/);
			t.price('RIVER', 1);
			await t.tick();
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).toBeNull();
		});

		it.each([
			['a stop in profit', { action: 'MOVE_STOP' as const, price: 1.02 }, 1.02],
			['breakeven', { action: 'BREAKEVEN' as const }, 1]
		])('gives a limit that has just filled %s', async (_, update, stop) => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			t.price('RIVER', 1);
			await t.exchange.order('RIVERUSDT', t.position().entryOrderId);
			t.price('RIVER', 1.05);
			await t.update(1, update);
			for (let check = 0; check < 3; check++) await t.tick();
			expect(t.position().status).toBe('OPEN');
			expect(t.stops()).toHaveLength(1);
			expect(t.stops()[0].trigger).toBe(stop);
		});

		it.each([
			{ action: 'MOVE_STOP' as const, price: 1.05 },
			{ action: 'BREAKEVEN' as const }
		])('takes the last stop of the author after $action', async update => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2, 1.3] });
			t.price('RIVER', 1);
			await t.exchange.order('RIVERUSDT', t.position().entryOrderId);
			await t.update(1, update);
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
			await t.tick();
			t.price('RIVER', 1.06);
			for (let check = 0; check < 2; check++) await t.tick();
			expect(t.stops().map(stop => stop.trigger)).toEqual([0.95]);
		});

		it('leaves no planned stop behind when the limit never filled', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			await t.update(1, { action: 'MOVE_STOP', price: 1.05 });
			await t.tick();
			expect(t.position().status).toBe('CANCELLED');
			const left = t.orders('STOP_LOSS').filter(row => row!.status === 'NEW');
			expect(left).toEqual([]);
		});

		it('does not call a limit cancelled while WEEX still has it', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			jest.spyOn(t.exchange, 'order').mockResolvedValue({
				status: 'CANCELING',
				executedQty: 0,
				avgPrice: 0
			});
			await t.update(1, { action: 'CANCEL_ENTRY' });
			await t.tick();
			expect(t.position().status).toBe('PENDING');
		});

		it('cancels a limit later when WEEX refused the first time', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			jest
				.spyOn(t.exchange, 'cancelOrder')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			await t.update(1, { action: 'CANCEL_ENTRY' });
			await t.tick();
			expect(t.position().status).toBe('PENDING');
			await t.tick();
			expect(t.position().status).toBe('CANCELLED');
			t.price('RIVER', 0.99);
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).toBeNull();
		});

		it('keeps a limit that filled before the author cancelled it', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			t.price('RIVER', 1);
			await t.exchange.positions();
			await t.update(1, { action: 'CANCEL_ENTRY' });
			await t.tick();
			expect(t.position().status).toBe('OPEN');
			expect(t.takes()).toHaveLength(1);
		});

		it('tells when the bot is already in and the author cancels the limit', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			await t.signal({ entry: 1.001 });
			await t.tick();
			await t.update(1, { action: 'CANCEL_ENTRY' });
			expect(t.position().status).toBe('OPEN');
			expect(t.sent.at(-1)).toMatch(/cancelled a limit/);
		});

		it('is silent about a limit that was not in the signal', async () => {
			const t = await opened();
			const { length } = t.sent;
			await t.update(1, { action: 'CANCEL_ENTRY' });
			expect(t.sent).toHaveLength(length);
		});
	});

	it('removes orders an earlier trade left on WEEX, but not those placed by hand', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		const left = (clientOrderId: string, triggerPrice: string) => ({
			symbol: 'RIVERUSDT',
			side: 'LONG' as const,
			triggerPrice,
			qty: '5',
			clientOrderId
		});
		await t.exchange.placeTakeProfit(left('cp7-t1-abc', '1.05'));
		await t.exchange.placeStopLoss(left('cp7-s-abc', '0.97'));
		await t.exchange.placeTakeProfit(left('by-hand', '1.5'));
		await t.signal();
		await t.tick();
		expect(t.stops().map((stop: any) => stop.trigger)).toEqual([0.9]);
		expect(t.takes().map(([price]) => price)).toEqual([1.5, 1.1, 1.2, 1.3]);
	});

	it('opens the trade even when old orders can not be read', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		jest
			.spyOn(t.exchange, 'waitingOrders')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.signal();
		expect(t.position().status).toBe('PENDING');
		expect(t.position().entryOrderId).toBeTruthy();
	});

	describe('an update under a signal without a position', () => {
		it('only tells when the bot holds the same coin by another signal', async () => {
			const t = await opened();
			await t.signal({ stop: 0.95 });
			expect(t.prisma.signal.rows[1]!.status).toBe('SKIPPED');
			await t.update(2, { action: 'CLOSE' });
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).not.toBeNull();
			expect(t.sent.at(-1)).toMatch(/CLOSE.*RIVER.*skipped.*by hand/s);
		});

		it('is silent when the open trade is in the other direction', async () => {
			const t = await opened();
			await t.signal({ side: 'SHORT', stop: 1.1, targets: [0.9] });
			const { length } = t.sent;
			await t.update(2, { action: 'CLOSE' });
			expect(await t.exchange.position('RIVERUSDT', 'LONG')).not.toBeNull();
			expect(t.sent).toHaveLength(length);
		});

		it('passes it on when the coin was opened by hand', async () => {
			const t = await desk();
			const { id } = await t.prisma.signal.create({
				data: {
					channelId: t.channelId,
					messageId: 77,
					symbol: 'EDGE',
					side: 'LONG',
					stop: 1,
					targets: [2],
					status: 'SKIPPED',
					skipReason: BY_HAND
				}
			});
			await t.update(id, { action: 'CLOSE' });
			expect(t.sent.at(-1)).toMatch(/EDGE.*CLOSE.*by hand/s);
			expect(t.sent.at(-1)).toContain('post of the author');
		});

		it('is silent when the trade is over', async () => {
			const t = await opened();
			await t.update(1, { action: 'CLOSE' });
			await t.tick();
			const { length } = t.sent;
			await t.update(1, { action: 'CLOSE' });
			expect(t.sent).toHaveLength(length);
		});
	});

	describe('an update about all trades', () => {
		async function two() {
			const t = await opened();
			t.price('BLESS', 2);
			await t.signal({ symbol: 'BLESS', stop: 1.8, targets: [2.2] });
			await t.tick();
			t.price('RIVER', 1.05);
			t.price('BLESS', 2.1);
			return t;
		}
		const stop = (t: Awaited<ReturnType<typeof two>>, id: number) =>
			Number(t.position(id).stopPrice);

		it('changes every open trade of the topic', async () => {
			const t = await two();
			await t.update(null, { action: 'BREAKEVEN', all: true });
			expect(stop(t, 1)).toBeGreaterThanOrEqual(1);
			expect(stop(t, 2)).toBeGreaterThanOrEqual(2);
		});

		it('changes only the trade it replies to and names the others', async () => {
			const t = await two();
			await t.update(1, { action: 'CLOSE', all: true });
			await t.tick();
			await t.tick();
			expect(t.position(1).status).toBe('CLOSED');
			expect(t.position(2).status).toBe('OPEN');
			expect(
				t.sent.some(text => /all trades.*RIVERUSDT.*BLESSUSDT/s.test(text))
			).toBe(true);
		});

		it.each([
			['BTC', ['OPEN', 'OPEN'], /nothing.*BLESSUSDT, RIVERUSDT/s],
			['RIVER', ['CLOSED', 'OPEN'], /only RIVERUSDT.*BLESSUSDT/s]
		])(
			'names the trades it leaves when the post also names %s',
			async (symbol, statuses, text) => {
				const t = await two();
				await t.update(null, { action: 'CLOSE', all: true, symbol });
				await t.tick();
				await t.tick();
				expect([1, 2].map(id => t.position(id).status)).toEqual(statuses);
				expect(t.sent.join('\n')).toMatch(text);
			}
		);

		it('says nothing about others when there are none', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			await t.update(1, { action: 'BREAKEVEN', all: true });
			expect(t.stops()[0].trigger).toBeGreaterThanOrEqual(1);
			expect(t.sent.join('\n')).not.toMatch(/all trades/);
		});

		it('finds the trade by the coin when the post is not a reply', async () => {
			const t = await two();
			await t.update(null, { action: 'BREAKEVEN', symbol: 'BLESS' });
			expect(stop(t, 1)).toBe(0.9);
			expect(stop(t, 2)).toBeGreaterThanOrEqual(2);
		});

		it('only tells about a post that is no reply and names no coin', async () => {
			const t = await opened();
			await t.update(null, { action: 'CLOSE' });
			expect(t.orders('CLOSE')).toEqual([]);
			expect(t.sent.at(-1)).toMatch(/CLOSE.*without replying.*by hand/s);
		});

		it('believes the reply when the coin it names is not open', async () => {
			const t = await opened();
			await t.update(1, { action: 'CLOSE', symbol: 'BTC' });
			expect(t.orders('CLOSE')).toHaveLength(1);
			expect(t.sent.at(-1)).toMatch(/RIVERUSDT: closing/);
		});

		it('is passed on when it names a coin that is not open and is no reply', async () => {
			const t = await two();
			await t.update(null, { action: 'BREAKEVEN', symbol: 'BTC' });
			expect(t.sent.at(-1)).toMatch(/without replying to a signal/);
		});

		it('asks the owner when a coin matches two trades', async () => {
			const t = await two();
			t.position(2).symbol = '1000RIVERUSDT';
			await t.update(null, { action: 'CLOSE', symbol: 'RIVER' });
			expect(t.orders('CLOSE')).toEqual([]);
			expect(t.sent.at(-1)).toMatch(/matches 2 positions.*by hand/);
		});

		it('names the open trades when it replies to a closed one', async () => {
			const t = await two();
			await t.update(1, { action: 'CLOSE' });
			await t.tick();
			await t.update(1, { action: 'BREAKEVEN', all: true });
			expect(t.sent.at(-1)).toMatch(/all trades.*nothing.*BLESSUSDT/s);
			expect(stop(t, 2)).toBe(1.8);
		});

		it('only tells when the reply names another open coin', async () => {
			const t = await two();
			await t.update(1, { action: 'CLOSE', symbol: 'BLESS' });
			expect(t.sent.at(-1)).toMatch(/CLOSE.*BLESS.*reply to RIVER/);
			await t.tick();
			expect(t.position(1).status).toBe('OPEN');
			expect(t.position(2).status).toBe('OPEN');
			await t.update(1, { action: 'CLOSE' });
			await t.tick();
			await t.update(1, { action: 'CLOSE', symbol: 'BLESS' });
			expect(t.sent.at(-1)).toMatch(/CLOSE.*BLESS.*reply to RIVER/);
			expect(t.position(2).status).toBe('OPEN');
		});
	});

	describe('a stop the price does not allow yet', () => {
		it('goes to breakeven when the price returns', async () => {
			const t = await opened();
			t.price('RIVER', 0.97);
			await t.update(1, { action: 'BREAKEVEN' });
			await t.tick();
			expect(t.stops()[0].trigger).toBe(0.9);
			expect(t.sent.at(-1)).toMatch(/stays at 0\.9/);
			t.price('RIVER', 1.02);
			await t.tick();
			expect(t.stops()[0].trigger).toBe(1);
			expect(Number(t.position().stopPrice)).toBe(1);
			await t.tick();
			expect(t.sent.filter(text => /moved to 1\b/.test(text))).toHaveLength(1);
		});

		it('is forgotten when the author names another stop', async () => {
			const t = await opened();
			t.price('RIVER', 0.97);
			await t.update(1, { action: 'BREAKEVEN' });
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
			t.price('RIVER', 1.05);
			await t.tick();
			expect(t.stops()[0].trigger).toBe(0.95);
		});
	});

	describe('when the author fixes a part', () => {
		/** Two checks later the takes cover all that is left, as saved */
		async function covered(t: Awaited<ReturnType<typeof desk>>, count = 3) {
			await t.tick();
			await t.tick();
			const size = t.takes().reduce((sum, [, part]) => sum + part, 0);
			expect(size).toBeCloseTo(Number(t.position().remainingQty), 6);
			expect(new Set(t.takes().map(([price]) => price)).size).toBe(count);
			const saved = t.orders('TAKE_PROFIT').filter(row => row.status === 'NEW');
			const waiting = await t.exchange.waitingOrders();
			const here = waiting.filter(item => /-[tb]/.test(item.clientId));
			expect(saved.map(row => row.exchangeOrderId).sort()).toEqual(
				here.map(item => item.id).sort()
			);
		}

		it('closes it later when WEEX gave no clear answer', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new Error('timeout'));
			t.price('RIVER', 1.05);
			await t.update(1, { partial: true });
			await t.tick();
			await t.tick();
			const { qty, remainingQty } = t.position();
			expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
			expect(t.takes().map(([price]) => price)).toEqual([1.2, 1.3]);
		});

		it('closes it although WEEX once did not show the position', async () => {
			const t = await opened();
			jest.spyOn(t.exchange, 'position').mockResolvedValueOnce(null);
			await t.update(1, { partial: true });
			await t.tick();
			const { qty, remainingQty } = t.position();
			expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
		});

		it('says that the part is not closed when WEEX refuses it', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValue(new WeexError(-1130, 'bad quantity', 'order'));
			await t.update(1, { action: 'BREAKEVEN', partial: true });
			expect(
				t.sent.some(text => /part is not closed.*bad quantity/s.test(text))
			).toBe(true);
			expect(t.stops()[0].trigger).toBeGreaterThan(1);
		});

		it('closes nothing more when the take has just filled for it', async () => {
			const t = await opened();
			const [take] = t.orders('TAKE_PROFIT');
			const live = (await t.exchange.position('RIVERUSDT', 'LONG'))!;
			const real = t.exchange.position.bind(t.exchange);
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementationOnce(async () => {
				t.price('RIVER', 1.1);
				await real('RIVERUSDT', 'LONG');
				throw new Error('order does not exist');
			});
			jest.spyOn(t.exchange, 'position').mockResolvedValue(live);
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { partial: true });
			expect(close).not.toHaveBeenCalled();
			expect(take!.status).toBe('NEW');
			expect(t.sent.at(-1)).toMatch(/just filled/);
		});

		it('cancels a take that WEEX accepted without an answer', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			await t.signal();
			const place = t.exchange.placeTakeProfit.bind(t.exchange);
			jest
				.spyOn(t.exchange, 'placeTakeProfit')
				.mockImplementationOnce(async order => {
					await place(order);
					throw new Error('timeout');
				});
			await t.tick();
			t.price('RIVER', 1.05);
			await t.update(1, { partial: true, take: 1 });
			expect(t.takes().map(([price]) => price)).toEqual([1.2, 1.3]);
		});

		it('waits when WEEX shows neither the take nor its fill yet', async () => {
			const t = await opened();
			const live = (await t.exchange.position('RIVERUSDT', 'LONG'))!;
			t.price('RIVER', 1.1);
			await t.exchange.position('RIVERUSDT', 'LONG');
			jest.spyOn(t.exchange, 'fills').mockResolvedValueOnce([]);
			jest.spyOn(t.exchange, 'position').mockResolvedValueOnce(live);
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { action: 'PARTIAL', partial: true, take: 1 });
			expect(close).not.toHaveBeenCalled();
			expect(t.sent.at(-1)).toMatch(/take 1, it is already done/);
		});

		it('looks twice for the fill of a take it could not cancel', async () => {
			const t = await opened();
			const live = (await t.exchange.position('RIVERUSDT', 'LONG'))!;
			const real = t.exchange.position.bind(t.exchange);
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementationOnce(async () => {
				t.price('RIVER', 1.1);
				await real('RIVERUSDT', 'LONG');
				throw new Error('order does not exist');
			});
			jest.spyOn(t.exchange, 'position').mockResolvedValue(live);
			jest.spyOn(t.exchange, 'fills').mockResolvedValueOnce([]);
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { partial: true });
			expect(close).not.toHaveBeenCalled();
			expect(t.sent.at(-1)).toMatch(/just filled/);
		});

		it('closes the usual part when the user removed the take on WEEX', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			await t.exchange.cancelAlgo(t.orders('TAKE_PROFIT')[0]!.exchangeOrderId);
			await t.update(1, { partial: true, take: 1 });
			await t.tick();
			const { qty, remainingQty } = t.position();
			expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
			expect(t.takes().map(([price]) => price)).toEqual([1.2, 1.3]);
		});

		it('leaves no part without a take when WEEX fails half way', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			const cancel = t.exchange.cancelAlgo.bind(t.exchange);
			let calls = 0;
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementation(async id => {
				if (++calls > 1) throw new Error('timeout');
				await cancel(id);
				jest
					.spyOn(t.exchange, 'waitingOrders')
					.mockRejectedValueOnce(new Error('WEEX is down'));
			});
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { partial: true, percent: 60 });
			expect(close).not.toHaveBeenCalled();
			expect(t.sent.at(-1)).toMatch(/part is not closed.*WEEX is down/s);
			await covered(t);
		});

		it('puts a take back when the database failed after its cancel', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			const cancel = t.exchange.cancelAlgo.bind(t.exchange);
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementationOnce(async id => {
				await cancel(id);
				jest
					.spyOn(t.prisma, '$transaction')
					.mockRejectedValueOnce(new Error('no database'));
			});
			await t.update(1, { partial: true });
			expect(t.sent.at(-1)).toMatch(/part is not closed.*no database/s);
			await covered(t);
		});

		it('puts a take back when WEEX refused the close', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new WeexError(-1130, 'bad quantity', 'order'));
			await t.update(1, { partial: true, percent: 10 });
			expect(t.orders('CLOSE').map(row => row.status)).toEqual(['REJECTED']);
			await covered(t);
		});

		it('does not put back a take that filled during the trouble', async () => {
			const t = await opened();
			const cancel = t.exchange.cancelAlgo.bind(t.exchange);
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementationOnce(async id => {
				t.price('RIVER', 1.1);
				await t.exchange.position('RIVERUSDT', 'LONG');
				jest
					.spyOn(t.exchange, 'fills')
					.mockRejectedValueOnce(new Error('WEEX is down'));
				return cancel(id);
			});
			await t.update(1, { partial: true });
			await covered(t, 2);
			const [first] = t.orders('TAKE_PROFIT');
			expect(first!.status).toBe('FILLED');
		});

		it('keeps a take whose cancel never reached WEEX', async () => {
			const t = await opened();
			const before = t.takes();
			jest
				.spyOn(t.exchange, 'cancelAlgo')
				.mockRejectedValueOnce(new Error('timeout'));
			jest
				.spyOn(t.exchange, 'waitingOrders')
				.mockResolvedValueOnce(await t.exchange.waitingOrders())
				.mockRejectedValueOnce(new Error('WEEX is down'));
			await t.update(1, { partial: true });
			const place = jest.spyOn(t.exchange, 'placeTakeProfit');
			await covered(t);
			expect(place).not.toHaveBeenCalled();
			expect(t.takes()).toEqual(before);
		});

		it('says how much of a take is left', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			await t.update(1, { partial: true, percent: 10 });
			expect(t.sent.at(-1)).toMatch(
				/fixed 10%, closing 9\.8 of 98\.5 by market, take 1 is now 29\.6 at 1\.1/
			);
			await covered(t);
		});

		it('goes on when the cancel of the take worked but its answer was lost', async () => {
			const t = await opened();
			const cancel = t.exchange.cancelAlgo.bind(t.exchange);
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementationOnce(async id => {
				await cancel(id);
				throw new Error('timeout');
			});
			await t.update(1, { partial: true });
			await t.tick();
			const { qty, remainingQty } = t.position();
			expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
		});

		it('places the rest of a take again when its cancel gave no answer', async () => {
			const t = await opened();
			const cancel = t.exchange.cancelAlgo.bind(t.exchange);
			jest.spyOn(t.exchange, 'cancelAlgo').mockImplementationOnce(async id => {
				await cancel(id);
				throw new Error('timeout');
			});
			await t.update(1, { partial: true, percent: 10 });
			await covered(t);
		});

		it.each<[string, object]>([
			['a part', {}],
			['take 1', { take: 1 }],
			['30%', { percent: 30 }],
			['30% of the initial size', { percent: 30, ofInitial: true }]
		])('tells that the author fixed %s', async (words, part) => {
			const t = await opened();
			await t.update(1, { partial: true, price: 1.05, ...part });
			expect(
				t.sent.some(text => text.includes(`author fixed ${words}, closing`))
			).toBe(true);
			expect(t.sent.join('\n')).not.toMatch(/author puts/);
		});

		it('keeps the rest when only the last take is left', async () => {
			const t = await desk();
			t.price('RIVER', 1);
			await t.signal({ targets: [1.1] });
			await t.tick();
			await t.update(1, { partial: true });
			await t.tick();
			const { qty, remainingQty } = t.position();
			expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
			expect(t.takes()).toEqual([[1.1, Number(remainingQty)]]);
		});
	});

	describe('a part of a position', () => {
		it('waits for a second look when WEEX shows no position', async () => {
			const t = await opened();
			const live = jest.spyOn(t.exchange, 'position');
			const close = jest.spyOn(t.exchange, 'closePosition');
			live.mockResolvedValueOnce(null);
			await t.update(1, { partial: true });
			expect(close).toHaveBeenCalledTimes(1);
			live.mockResolvedValue(null);
			await t.update(1, { partial: true });
			expect(close).toHaveBeenCalledTimes(1);
			expect(t.sent.at(-1)).toMatch(/shows no position/);
		});

		it('is not sold again when its take has filled', async () => {
			const t = await opened();
			const live = await t.exchange.position('RIVERUSDT', 'LONG');
			t.price('RIVER', 1.1);
			await t.exchange.position('RIVERUSDT', 'LONG');
			// WEEX shows the smaller size a moment later
			jest.spyOn(t.exchange, 'position').mockResolvedValue(live);
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { partial: true, take: 1 });
			expect(close).not.toHaveBeenCalled();
			expect(t.sent.at(-1)).toMatch(/take 1, it is already done/);
		});

		it('smaller than one lot is not sold', async () => {
			const t = await opened();
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { partial: true, percent: 0.05 });
			expect(close).not.toHaveBeenCalled();
			expect(t.takes()).toHaveLength(3);
			expect(t.sent.at(-1)).toMatch(/below the minimum 0\.1, nothing closed/);
		});

		it('leaves a take that can not be cancelled', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'cancelAlgo')
				.mockRejectedValue(new Error('WEEX is busy'));
			await t.update(1, { partial: true });
			expect(t.takes()).toHaveLength(3);
			expect(t.orders('TAKE_PROFIT').map(row => row.status)).toEqual(
				Array(3).fill('NEW')
			);
			expect(t.sent.join('\n')).toMatch(/take 1 could not be cancelled/);
		});
	});

	it('keeps the takes when WEEX has stopped API orders on the coin', async () => {
		const t = await opened();
		const info = await t.exchange.symbolInfo('RIVERUSDT');
		jest.spyOn(t.exchange, 'symbolInfo').mockResolvedValue(null);
		jest.spyOn(t.exchange, 'manualInfo').mockResolvedValue(info);
		const cancel = jest.spyOn(t.exchange, 'cancelAlgo');
		await t.update(1, { partial: true });
		expect(cancel).not.toHaveBeenCalled();
		expect(t.takes()).toHaveLength(3);
		expect(t.sent.at(-1)).toMatch(/RIVERUSDT.*API.*by hand/);
	});

	it('never closes the whole trade when only Claude saw the part', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ targets: [1.1] });
		await t.tick();
		await t.update(1, { partial: true, take: 1, unsure: true });
		await t.tick();
		const { qty, remainingQty } = t.position();
		expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
	});

	it.each([
		['opens', 1.02, 'OPENED'],
		['skips', 1.05, 'SKIPPED']
	])('%s a signal finished late at the price %s', async (_, price, status) => {
		const t = await desk();
		t.price('RIVER', price);
		await t.signal({ ageMin: 8 });
		expect(t.prisma.signal.rows[0]!.status).toBe(status);
	});

	it('opens a fresh signal although its first target is near', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ targets: [1.03, 1.2] });
		expect(t.prisma.signal.rows[0]!.status).toBe('OPENED');
	});

	it('shows the post when it skips the signal', async () => {
		const t = await desk();
		t.price('RIVER', 1.2);
		await t.signal();
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toMatch(/skipped.*wrong side.*post of the author/s);
	});

	it('tells which targets are on the wrong side of the stop', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ ignored: [0.12] });
		expect(t.position().status).toBe('PENDING');
		expect(t.sent.at(-1)).toMatch(
			/⏳ <b>LONG RIVER[^]*0\.12 is on the wrong side/
		);
	});

	it.each([
		[2, 'take 2 at 1.15'],
		[null, 'a take at 1.15']
	])('only tells when the author moves take %s', async (take, words) => {
		const t = await opened();
		const before = [t.takes(), t.stops()[0].trigger];
		await t.update(1, { action: 'MOVE_TAKE', price: 1.15, take });
		expect(t.sent.at(-1)).toContain(words);
		expect(t.sent.at(-1)).toContain('post of the author');
		expect([t.takes(), t.stops()[0].trigger]).toEqual(before);
	});

	it('drops a target that is out of reach and keeps the trade', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ targets: [1.1, 1.2, 13] });
		expect(t.sent.at(-1)).toMatch(/13/);
		await t.tick();
		expect(t.takes().map(([price]) => price)).toEqual([1.1, 1.2]);
	});

	it('tells the user even when the database is down', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		jest
			.spyOn(t.prisma.signal, 'update')
			.mockRejectedValue(new Error('no database'));
		jest
			.spyOn(t.exchange, 'lastPrice')
			.mockRejectedValue(new Error('no price'));
		await t.signal();
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toContain('no price');
	});

	it('does not call a trade failed when only its status was not saved', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		jest
			.spyOn(t.prisma.signal, 'update')
			.mockRejectedValueOnce(new Error('no database'));
		await t.signal();
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toContain('⏳ <b>LONG RIVER');
		expect(t.prisma.signal.rows[0]!.status).not.toBe('FAILED');
	});

	describe('the loss of the day', () => {
		it('counts what an open trade has already lost', async () => {
			const t = await opened();
			t.price('RIVER', 0.95);
			await t.update(1, { partial: true, percent: 50 });
			await t.tick();
			const { status, pnlUsd } = t.position();
			expect(status).toBe('OPEN');
			expect(Number(pnlUsd)).toBeLessThan(-1);
			expect(await t.trading.lossToday()).toBeCloseTo(-pnlUsd);
		});

		it('is zero on a day with a profit', async () => {
			const t = await desk();
			await t.prisma.position.create({
				data: {
					dryRun: false,
					closedAt: new Date(),
					status: 'CLOSED',
					pnlUsd: 25
				}
			});
			expect(await t.trading.lossToday()).toBe(0);
		});

		it('is not hidden by the profit of an open trade', async () => {
			const t = await desk();
			const now = { dryRun: false, openedAt: new Date(), closedAt: new Date() };
			for (const row of [
				{ ...now, status: 'CLOSED', pnlUsd: -30 },
				{ ...now, status: 'TP1_HIT', pnlUsd: 25 }
			]) {
				await t.prisma.position.create({ data: row });
			}
			expect(await t.trading.lossToday()).toBe(30);
		});
	});

	describe('a trade that is not there', () => {
		it.each<[string, object, RegExp]>([
			['is closed', { status: 'CLOSED' }, /closed/],
			['belongs to the paper mode', { dryRun: true }, /paper mode/]
		])('is left alone when it %s', async (_, state, why) => {
			const t = await opened();
			Object.assign(t.position(), state);
			const { trading } = t;
			await expect(trading.close(1, 'x')).rejects.toMatchObject({
				status: 409,
				message: expect.stringMatching(why)
			});
			await expect(trading.moveStop(1, 0.95)).rejects.toThrow(why);
			await expect(trading.moveStopToBreakeven(1)).rejects.toThrow(why);
			expect(t.stops()[0].trigger).toBe(0.9);
			expect(t.orders('CLOSE')).toEqual([]);
		});

		it('is left alone by the paper bot when it is live', async () => {
			const t = await opened();
			(t.trading as any).config.dryRun = true;
			await expect(t.trading.close(1, 'x')).rejects.toThrow(/live mode/);
		});

		it('is not found by a wrong number', async () => {
			const t = await opened();
			const wrong = t.trading.close(99, 'x');
			await expect(wrong).rejects.toMatchObject({ status: 404 });
		});

		it('is closed on the next check when WEEX did not show it for a moment', async () => {
			const t = await opened();
			const close = jest.spyOn(t.exchange, 'closePosition');
			jest.spyOn(t.exchange, 'position').mockResolvedValueOnce(null);
			await t.update(1, { action: 'CLOSE' });
			expect(close).not.toHaveBeenCalled();
			expect(t.sent.at(-1)).toMatch(/no position now.*next check/);
			await t.tick();
			await t.tick();
			expect(t.position().status).toBe('CLOSED');
		});

		it('has no breakeven before the entry fills', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			await expect(t.trading.moveStopToBreakeven(1)).rejects.toThrow(
				/not filled/
			);
		});
	});

	describe('a command over the API answers', () => {
		const api = ({ trading, prisma }: Awaited<ReturnType<typeof desk>>) =>
			new PositionsController(prisma as never, trading, new TradingLock());

		it('what happens to a close', async () => {
			const t = await opened();
			expect((await api(t).close(1)).result).toBe('closing');
		});

		it('why a close did not work and that it goes on', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new Error('timeout'));
			await expect(api(t).close(1)).rejects.toMatchObject({
				status: 502,
				message: expect.stringMatching(/not closed yet.*timeout.*try again/)
			});
			expect((await api(t).close(1)).result).toBe('already closing');
		});

		it('why the stop did not move', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			jest
				.spyOn(t.exchange, 'moveStop')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			await expect(api(t).breakeven(1)).rejects.toMatchObject({
				status: 502,
				message: expect.stringMatching(/still at 0\.9.*WEEX is busy/)
			});
		});

		it('that WEEX shows no position to close', async () => {
			const t = await opened();
			jest.spyOn(t.exchange, 'position').mockResolvedValueOnce(null);
			expect((await api(t).close(1)).result).toBe('no position on WEEX');
		});

		it('that a waiting entry is cancelled', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			expect((await api(t).close(1)).result).toBe('cancelling the entry');
		});

		it('what happens to the stop', async () => {
			const t = await opened();
			t.price('RIVER', 0.95);
			expect((await api(t).breakeven(1)).result).toBe(
				'waiting for the price to return'
			);
			t.price('RIVER', 1.05);
			expect((await api(t).breakeven(1)).result).toBe('moved');
			expect((await api(t).breakeven(1)).result).toBe('already there');
		});
	});

	describe('when the author moves the stop', () => {
		it.each([
			['MOVE_STOP', 'the stop'],
			['MOVE_TAKE', 'a take']
		] as const)('says so when a %s has no price', async (action, what) => {
			const t = await opened();
			await t.update(1, { action, price: null });
			expect(t.sent.at(-1)).toMatch(
				new RegExp(`RIVERUSDT.*author moves ${what}.*no price.*by hand`)
			);
			expect(t.stops()[0].trigger).toBe(0.9);
			expect(t.position().status).toBe('OPEN');
		});

		it('says nothing about prices when the author only fixes a part', async () => {
			const t = await opened();
			await t.update(1, { action: 'PARTIAL', partial: true });
			expect(t.sent.join('\n')).not.toMatch(/no price/);
		});

		it('plans nothing more when WEEX took the new stop at once', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			await t.update(1, { action: 'MOVE_STOP', price: 0.98 });
			expect(t.stops()[0].trigger).toBe(0.98);
			expect(t.orders('STOP_LOSS')).toEqual([]);
		});

		it('refuses an edited stop behind the entry of a waiting limit', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			await t.update(1, { action: 'MOVE_STOP', price: 1.05 }, 0.9);
			expect(t.position().status).toBe('PENDING');
			expect(t.orders('CLOSE')).toEqual([]);
			expect(Number(t.position().stopPrice)).toBe(0.9);
			expect(t.sent.at(-1)).toMatch(/1\.05.*past the entry price 1,/);
		});

		it('says where the stop stays when the price is already past the new one', async () => {
			const t = await opened();
			t.price('RIVER', 0.95);
			await t.update(1, { action: 'MOVE_STOP', price: 0.98 });
			expect(t.stops()[0].trigger).toBe(0.9);
			expect(t.sent.at(-1)).toMatch(
				/0\.98.*past the market price 0\.95.*stays at 0\.9.*by hand/s
			);
		});

		it('refuses a stop that loses much more than the risk', async () => {
			const t = await opened();
			await t.update(1, { action: 'MOVE_STOP', price: 0.2 });
			expect(t.stops()[0].trigger).toBe(0.9);
			expect(Number(t.position().stopPrice)).toBe(0.9);
			expect(t.sent.at(-1)).toMatch(/0\.2.*\$\d+.*risk/);
		});

		it('says how much to close by hand to agree with a wider stop', async () => {
			const t = await opened();
			await t.update(1, { action: 'MOVE_STOP', price: 0.8 });
			// $10 / (0.2 to the stop + fees of both orders) = 49.6
			// A close by hand in profit moves the stop to breakeven first
			expect(t.sent.at(-1)).toMatch(
				/close 48\.9 of 98\.5.*wait for the bot.*then move the stop/
			);
		});

		it('refuses it for a limit that has not filled yet', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			await t.update(1, { action: 'MOVE_STOP', price: 0.2 });
			expect(Number(t.position().stopPrice)).toBe(0.9);
			expect(t.sent.at(-1)).toMatch(/stays at 0\.9, decide by hand/);
		});

		it('moves it later when the bot does not know the stop on WEEX yet', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			t.position().slOrderId = null;
			const move = jest.spyOn(t.exchange, 'moveStop');
			await t.update(1, { action: 'MOVE_STOP', price: 0.98 });
			expect(move).not.toHaveBeenCalled();
			expect(t.sent.at(-1)).toMatch(/still at 0\.9.*not known yet.*try again/);
			for (let check = 0; check < 3; check++) await t.tick();
			expect(t.stops()[0].trigger).toBe(0.98);
		});

		it('takes a wider stop when closed parts already pay for it', async () => {
			const t = await opened();
			t.price('RIVER', 1.1);
			await t.tick();
			expect(t.stops()[0].trigger).toBeGreaterThan(1);
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
			expect(t.stops()[0].trigger).toBe(0.95);
		});

		it('goes to breakeven after the first take that fills later', async () => {
			const t = await opened();
			t.price('RIVER', 1.02);
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
			t.price('RIVER', 1.1);
			await t.tick();
			expect(t.stops()[0].trigger).toBeGreaterThan(1);
		});

		it('still goes to breakeven after a take when a part closed at a loss', async () => {
			const t = await opened();
			let now = Date.now();
			jest.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
			t.price('RIVER', 0.95);
			await t.update(1, { action: 'PARTIAL', partial: true, percent: 30 });
			await t.tick();
			await t.update(1, { action: 'MOVE_STOP', price: 0.92 });
			expect(t.position().status).toBe('OPEN');
			t.price('RIVER', 1.2);
			await t.tick();
			expect(t.position().status).toBe('TP1_HIT');
			expect(t.stops()[0].trigger).toBeGreaterThan(1);
		});

		it('does not fight the author after the first take', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'moveStop')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			t.price('RIVER', 1.1);
			await t.tick();
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
			await t.tick();
			expect(t.stops()[0].trigger).toBe(0.95);
		});

		it('moves the stop later when WEEX refused the first time', async () => {
			const t = await opened();
			t.price('RIVER', 1.05);
			jest
				.spyOn(t.exchange, 'moveStop')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			await t.update(1, { action: 'MOVE_STOP', price: 0.98 });
			expect(t.sent.at(-1)).toMatch(/still at 0\.9.*WEEX is busy.*try again/);
			await t.tick();
			expect(t.stops()[0].trigger).toBe(0.98);
			expect(Number(t.position().stopPrice)).toBe(0.98);
		});

		it('does not try a wider stop again when WEEX refused it', async () => {
			const t = await opened();
			t.price('RIVER', 1.1);
			await t.tick();
			const { trigger } = t.stops()[0];
			jest
				.spyOn(t.exchange, 'moveStop')
				.mockRejectedValueOnce(new Error('WEEX is busy'));
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
			expect(t.sent.at(-1)).toMatch(/not at 0\.95.*WEEX is busy\)$/);
			expect(t.orders('STOP_LOSS')).toEqual([]);
			await t.tick();
			expect(t.stops()[0].trigger).toBe(trigger);
		});

		it('does not loosen a stop that has moved since the edited post', async () => {
			const t = await opened();
			t.price('RIVER', 1.1);
			await t.tick();
			const { trigger } = t.stops()[0];
			await t.update(1, { action: 'MOVE_STOP', price: 0.95 }, 0.9);
			expect(t.stops()[0].trigger).toBe(trigger);
			expect(t.sent.at(-1)).toMatch(/edited.*0\.95.*keeps/);
			await t.update(1, { action: 'MOVE_STOP', price: 1.05 }, 0.9);
			expect(t.stops()[0].trigger).toBe(1.05);
		});

		it('follows an edit in both directions while the stop is where it was', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, stop: 0.90009, targets: [1.2] });
			await t.update(1, { action: 'MOVE_STOP', price: 0.899 }, 0.90009);
			expect(Number(t.position().stopPrice)).toBe(0.899);
			t.price('RIVER', 1);
			await t.tick();
			await t.update(1, { action: 'MOVE_STOP', price: 0.898 }, 0.899);
			expect(t.stops()[0].trigger).toBe(0.898);
		});

		it('sets the bare entry when the profit does not cover the fees', async () => {
			const t = await opened();
			t.price('RIVER', 1.001);
			await t.update(1, { action: 'BREAKEVEN' });
			expect(t.stops()[0].trigger).toBe(1);
		});
	});

	it('closes the first take although the second was closed before it', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ targets: [1.1, 1.2] });
		await t.tick();
		t.price('RIVER', 1.05);
		await t.update(1, { partial: true, take: 2 });
		await t.tick();
		expect(t.takes().map(([price]) => price)).toEqual([1.1]);
		await t.update(1, { partial: true, take: 1 });
		await t.tick();
		expect(t.takes()).toHaveLength(0);
		expect(t.sent.some(text => text.includes('already done'))).toBe(false);
	});

	it('keeps the take that WEEX has not taken yet out of the way', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.tick();
		t.price('RIVER', 1.05);
		const cancel = jest.spyOn(t.exchange, 'cancelAlgo');
		await t.update(1, { partial: true, take: 1 });
		expect(cancel).not.toHaveBeenCalled();
		await t.tick();
		const { qty, remainingQty } = t.position();
		expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
		expect(t.takes().map(([price]) => price)).toEqual([1.2, 1.3]);
	});
});
