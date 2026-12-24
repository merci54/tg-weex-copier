import type { OrderState } from '../src/exchange/exchange.types';
import { desk, skipWaits } from './harness';

const LONG = ['RIVERUSDT', 'LONG'] as const;

describe('PositionMonitor', () => {
	beforeEach(() => void skipWaits());
	afterEach(() => jest.restoreAllMocks());

	async function opened() {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		await t.tick();
		return t;
	}

	it('places three takes and keeps the stop after the fill', async () => {
		const t = await opened();
		expect(t.position().status).toBe('OPEN');
		expect(t.stops()).toHaveLength(1);
		expect(t.takes().map(([price]) => price)).toEqual([1.1, 1.2, 1.3]);
	});

	it('keeps the stop when WEEX once answers without the position', async () => {
		const t = await opened();
		jest.spyOn(t.exchange, 'positions').mockResolvedValueOnce([]);
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.stops()).toHaveLength(1);
		expect(t.takes()).toHaveLength(3);
	});

	it('books the exact result as soon as the fills show the close', async () => {
		const t = await opened();
		const cancel = jest.spyOn(t.exchange, 'cancelProtectOrders');
		t.price('RIVER', 0.88);
		await t.tick();
		expect(cancel).toHaveBeenCalledTimes(1);
		const fills = await t.exchange.fills('RIVERUSDT', 0);
		const paid = fills.reduce((sum, fill) => sum + fill.commission, 0);
		const qty = Number(t.position().qty);
		expect(t.position().status).toBe('CLOSED');
		expect(Number(t.position().pnlUsd)).toBeCloseTo((0.88 - 1) * qty - paid);
		expect(t.takes()).toHaveLength(0);
	});

	it('counts two trades on one coin within a minute apart', async () => {
		const t = await opened();
		t.price('RIVER', 0.88);
		await t.tick();
		const closedAt = Date.now();
		while (Date.now() === closedAt);
		t.price('RIVER', 1);
		await t.signal();
		await t.tick();
		t.price('RIVER', 1.1);
		await t.tick();
		expect(t.position(2).status).toBe('TP1_HIT');
		t.price('RIVER', 1);
		await t.tick();
		const { status, qty, pnlUsd } = t.position(2);
		expect(status).toBe('CLOSED');
		expect(Number(pnlUsd)).toBeGreaterThan(0.1 * 0.4 * Number(qty) * 0.9);
	});

	it('closes by an estimate only after half an hour without the position', async () => {
		const t = await opened();
		jest.spyOn(t.exchange, 'fills').mockRejectedValue(new Error('no fills'));
		t.price('RIVER', 0.88);
		for (let check = 1; check < 360; check++) await t.tick();
		expect(t.position().status).toBe('OPEN');
		await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(t.sent.at(-2)).toMatch(/🩸[^]*~−\$[^]*~0\.88/);
	});

	it('leaves the stop on WEEX when nothing confirms the close', async () => {
		const t = await opened();
		jest.spyOn(t.exchange, 'positions').mockResolvedValue([]);
		for (let check = 0; check < 360; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(t.stops()).toHaveLength(1);
		expect(t.takes()).toHaveLength(3);
		expect(t.sent.at(-1)).toMatch(/RIVERUSDT.*stop.*left on WEEX/);
	});

	it('says that WEEX hides the position and goes on when it is back', async () => {
		const t = await opened();
		const hidden = jest.spyOn(t.exchange, 'positions').mockResolvedValue([]);
		const said = () =>
			t.sent.filter(text => text.includes('shows no position')).length;
		for (let check = 1; check < 12; check++) await t.tick();
		expect(said()).toBe(0);
		for (let check = 0; check < 30; check++) await t.tick();
		expect(said()).toBe(1);
		hidden.mockRestore();
		t.price('RIVER', 1.1);
		await t.tick();
		expect(t.position().status).toBe('TP1_HIT');
	});

	it('does not take the fills of an earlier trade for its own', async () => {
		const t = await opened();
		t.price('RIVER', 0.88);
		await t.tick();
		const old = await t.exchange.fills('RIVERUSDT', 0);
		t.price('RIVER', 1);
		await t.signal();
		jest.spyOn(t.exchange, 'fills').mockResolvedValue(old);
		jest.spyOn(t.exchange, 'position').mockResolvedValue(null);
		await t.tick();
		expect(t.position(2).status).toBe('PENDING');
	});

	it('does not lose the result when the database fails at the close', async () => {
		const t = await opened();
		t.price('RIVER', 0.88);
		const update = t.prisma.order.updateMany;
		t.prisma.order.updateMany = async () => {
			t.prisma.order.updateMany = update;
			throw new Error('no database');
		};
		await t.tick();
		await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(t.sent.filter(text => text.includes('Result'))).toHaveLength(1);
	});

	it('takes the average entry price that WEEX shows for the position', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		const qty = Number(t.position().qty);
		jest.spyOn(t.exchange, 'order').mockResolvedValue({
			status: 'FILLED',
			executedQty: qty,
			avgPrice: 1.002
		});
		jest
			.spyOn(t.exchange, 'position')
			.mockResolvedValue({ size: qty, entryPrice: 1.0011000000000001 });
		await t.tick();
		expect(t.position().entryPrice).toBe(1.0011);
	});

	it('does not touch the stop that came with the entry when it is right', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		const move = jest.spyOn(t.exchange, 'moveStop');
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(move).not.toHaveBeenCalled();
	});

	it('skips a check while the last one is still running', async () => {
		const t = await opened();
		const real = await t.exchange.positions();
		let answer: (list: typeof real) => void = () => undefined;
		const live = jest
			.spyOn(t.exchange, 'positions')
			.mockImplementation(() => new Promise(resolve => (answer = resolve)));
		const first = t.tick();
		while (!live.mock.calls.length) await Promise.resolve();
		await t.tick();
		answer(real);
		await first;
		expect(live).toHaveBeenCalledTimes(1);
	});

	it('warns when a check hangs', async () => {
		const t = await opened();
		const now = Date.now();
		jest
			.spyOn(t.exchange, 'positions')
			.mockImplementation(() => new Promise(() => undefined));
		void t.tick();
		const { length } = t.sent;
		await t.tick();
		expect(t.sent).toHaveLength(length);
		jest.spyOn(Date, 'now').mockReturnValue(now + 3 * 60_000);
		await t.tick();
		expect(t.sent.at(-1)).toMatch(/check hangs/);
	});

	it('asks WEEX once for all positions', async () => {
		const t = await opened();
		t.price('BLESS', 2);
		await t.signal({ symbol: 'BLESS', stop: 1.9, targets: [2.2] });
		await t.tick();
		const positions = jest.spyOn(t.exchange, 'positions');
		const waiting = jest.spyOn(t.exchange, 'waitingOrders');
		await t.tick();
		expect(positions).toHaveBeenCalledTimes(1);
		expect(waiting).toHaveBeenCalledTimes(1);
	});

	it('leaves WEEX alone while there is nothing to do', async () => {
		const t = await opened();
		const info = jest.spyOn(t.exchange, 'symbolInfo');
		await t.tick();
		expect(info).not.toHaveBeenCalled();
		t.price('RIVER', 0.88);
		await t.tick();
		const positions = jest.spyOn(t.exchange, 'positions');
		await t.tick();
		expect(positions).not.toHaveBeenCalled();
	});

	it('marks the orders that really filled', async () => {
		const t = await opened();
		t.price('RIVER', 1.1);
		await t.tick();
		const state = () => t.orders('TAKE_PROFIT').map(order => order.status);
		expect(state()).toEqual(['FILLED', 'NEW', 'NEW']);
		t.price('RIVER', 0.99);
		await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(state()).toEqual(['FILLED', 'CANCELED', 'CANCELED']);
		expect(t.orders('ENTRY')[0]!.status).toBe('FILLED');
	});

	it('waits for a filled entry that WEEX does not list yet', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest.spyOn(t.exchange, 'position').mockResolvedValueOnce(null);
		await t.tick();
		expect(t.position().status).toBe('PENDING');
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.takes()).toHaveLength(3);
	});

	it('does not pull a better stop back to breakeven after the first take', async () => {
		const t = await opened();
		t.price('RIVER', 1.08);
		await t.update(1, { action: 'MOVE_STOP', price: 1.06 });
		expect(t.stops()[0].trigger).toBe(1.06);
		t.price('RIVER', 1.1);
		await t.tick();
		expect(Number(t.position().remainingQty)).toBeLessThan(
			Number(t.position().qty)
		);
		expect(t.stops()[0].trigger).toBe(1.06);
	});

	it('does not pull a better stop back when the author says breakeven', async () => {
		const t = await opened();
		t.price('RIVER', 1.08);
		await t.update(1, { action: 'MOVE_STOP', price: 1.06 });
		await t.update(1, { action: 'BREAKEVEN' });
		expect(t.stops()[0].trigger).toBe(1.06);
	});

	it('tries breakeven again when WEEX refused it the first time', async () => {
		const t = await opened();
		jest
			.spyOn(t.exchange, 'moveStop')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		t.price('RIVER', 1.1);
		await t.tick();
		expect(t.stops()[0].trigger).toBe(0.9);
		await t.tick();
		expect(t.stops()[0].trigger).toBeGreaterThan(1);
		expect(t.position().status).toBe('TP1_HIT');
	});

	it('sets breakeven later when the price fell back before the check', async () => {
		const t = await opened();
		t.price('RIVER', 1.1);
		await t.exchange.position(...LONG);
		t.price('RIVER', 0.99);
		await t.tick();
		expect(t.stops()[0].trigger).toBe(0.9);
		t.price('RIVER', 1.02);
		await t.tick();
		expect(t.stops()[0].trigger).toBeGreaterThan(1);
	});

	it('places a take later when WEEX refused it at first', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.tick();
		expect(t.takes()).toHaveLength(2);
		await t.tick();
		expect(
			t
				.takes()
				.map(([price]) => price)
				.sort()
		).toEqual([1.1, 1.2, 1.3]);
	});

	it('closes a part by market when its target passed before the take stood', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.tick();
		t.price('RIVER', 1.12);
		await t.tick();
		await t.tick();
		const { qty, remainingQty } = t.position();
		expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
		expect(t.takes().map(([price]) => price)).toEqual([1.2, 1.3]);
	});

	it('does not place a take twice when WEEX took it without an answer', async () => {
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
		await t.tick();
		expect(t.takes().map(([price]) => price)).toEqual([1.1, 1.2, 1.3]);
		expect(t.orders('TAKE_PROFIT').every(order => order.exchangeOrderId)).toBe(
			true
		);
	});

	it('places no take while it can not see which ones are there', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		const place = jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.tick();
		const list = jest
			.spyOn(t.exchange, 'waitingOrders')
			.mockRejectedValue(new Error('no list'));
		await t.tick();
		expect(place).toHaveBeenCalledTimes(3);
		list.mockRestore();
		await t.tick();
		expect(t.takes()).toHaveLength(3);
	});

	it('tries a take that WEEX refuses less and less often', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ targets: [1.1] });
		const place = jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValue(new Error('refused'));
		const tries: number[] = [];
		for (let check = 1; check <= 24; check++) {
			const before = place.mock.calls.length;
			await t.tick();
			if (place.mock.calls.length > before) tries.push(check);
		}
		expect(tries).toEqual([1, 2, 3, 12, 24]);
		expect(t.sent.at(-1)).toMatch(/take 98\.5 at 1\.1 is not placed.*refused/);
	});

	it('does not sell more than is left', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValue(new Error('WEEX is busy'));
		await t.tick();
		await t.exchange.closePosition(...LONG, '78.5');
		const close = jest.spyOn(t.exchange, 'closePosition');
		t.price('RIVER', 1.35);
		await t.tick();
		expect(close.mock.calls.map(call => call[2])).toEqual(['20.0']);
		expect(t.orders('TAKE_PROFIT').map(order => order.status)).toEqual([
			'NEW',
			'CANCELED',
			'CANCELED'
		]);
		await t.tick();
		expect(t.position().status).toBe('CLOSED');
	});

	it('takes over a stop the user has set instead of ours', async () => {
		const t = await opened();
		await t.exchange.cancelAlgo(t.stops()[0].id);
		const id = await t.exchange.placeStopLoss({
			symbol: LONG[0],
			side: LONG[1],
			triggerPrice: '0.93',
			clientOrderId: 'web-1'
		});
		for (let check = 0; check < 3; check++) await t.tick();
		expect(t.stops().map(stop => stop.id)).toEqual([id]);
		expect(t.position()).toMatchObject({ slOrderId: id, stopPrice: 0.93 });
	});

	it('forgets a waiting stop when the one on WEEX is already better', async () => {
		const t = await opened();
		t.price('RIVER', 0.97);
		await t.update(1, { action: 'BREAKEVEN' });
		t.price('RIVER', 1.08);
		await t.exchange.moveStop(t.stops()[0].id, '1.06');
		await t.tick();
		expect(t.stops()[0].trigger).toBe(1.06);
		expect(t.orders('STOP_LOSS').map(order => order.status)).toEqual([
			'CANCELED'
		]);
	});

	it('places no take for a target that gets no coins', async () => {
		const t = await desk({ riskPerTradeUsd: 0.025 });
		t.price('RIVER', 1);
		await t.signal({ targets: [1.1, 1.2, 1.3] });
		await t.tick();
		expect(Number(t.position().qty)).toBe(0.2);
		expect(t.takes().map(([, qty]) => qty)).toEqual([0.1, 0.1]);
		expect(t.orders('TAKE_PROFIT')).toHaveLength(2);
	});

	it('leaves the stop where the user moved it on WEEX', async () => {
		const t = await opened();
		await t.exchange.moveStop(t.stops()[0].id, '0.95');
		await t.tick();
		await t.tick();
		expect(t.stops()[0].trigger).toBe(0.95);
		expect(Number(t.position().stopPrice)).toBe(0.95);
	});

	it('closes by market when there is no stop and the price is past it', async () => {
		const t = await opened();
		await t.exchange.cancelAlgo(t.stops()[0].id);
		t.price('RIVER', 0.89);
		for (let check = 0; check < 4; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(t.orders('CLOSE')).toHaveLength(1);
		expect(t.orders('CLOSE')[0]!.status).toBe('FILLED');
	});

	it('closes at once when the stop can not be placed after the fill', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest.spyOn(t.exchange, 'findStopLoss').mockResolvedValue(null);
		jest
			.spyOn(t.exchange, 'placeStopLoss')
			.mockRejectedValue(new Error('refused'));
		await t.tick();
		expect(await t.exchange.position(...LONG)).toBeNull();
		await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(Number(t.position().pnlUsd)).toBeLessThan(0);
	});

	describe('a limit entry', () => {
		const limit = async (state: Partial<OrderState> = {}) => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2, 1.3] });
			const id = t.position().entryOrderId;
			const real = t.exchange.order.bind(t.exchange);
			jest
				.spyOn(t.exchange, 'order')
				.mockImplementation(async (symbol, orderId) => ({
					...(await real(symbol, orderId)),
					...state
				}));
			return { ...t, id };
		};
		const age = (t: Awaited<ReturnType<typeof limit>>, minutes: number) => {
			t.position().createdAt = new Date(Date.now() - minutes * 60_000);
		};

		it('is cancelled when it waits too long', async () => {
			const t = await limit();
			await t.tick();
			expect(t.position().status).toBe('PENDING');
			age(t, 61);
			await t.tick();
			expect(t.position().status).toBe('CANCELLED');
			expect(t.sent.at(-1)).toContain('60 min');
		});

		it('is reported when WEEX refuses to cancel it', async () => {
			const t = await limit();
			age(t, 61);
			jest
				.spyOn(t.exchange, 'cancelOrder')
				.mockRejectedValue(new Error('cancel refused'));
			for (let check = 0; check < 3; check++) await t.tick();
			expect(t.position().status).toBe('PENDING');
			expect(t.sent.at(-1)).toContain('cancel refused');
		});

		it('is kept when it fills right before the cancel', async () => {
			const t = await desk();
			t.price('RIVER', 1.1);
			await t.signal({ entry: 1, targets: [1.2] });
			const { entryOrderId } = t.position();
			jest.spyOn(t.exchange, 'cancelOrder').mockImplementation(async () => {
				t.price('RIVER', 1);
				await t.exchange.order(LONG[0], entryOrderId);
				throw new Error('order is filled');
			});
			await t.update(1, { action: 'CANCEL_ENTRY' });
			await t.tick();
			expect(t.position().status).toBe('OPEN');
			expect(t.stops()).toHaveLength(1);
			expect(t.takes()).toHaveLength(1);
			expect(t.sent.join('\n')).toMatch(/filled before the cancel.*keeps it/);
		});

		it('stays watched while WEEX has not confirmed the cancel', async () => {
			const t = await limit({ status: 'CANCELING' });
			jest.spyOn(t.exchange, 'cancelOrder').mockResolvedValue(undefined);
			const { length } = t.sent;
			age(t, 61);
			for (let check = 0; check < 5; check++) await t.tick();
			expect(t.position().status).toBe('PENDING');
			expect(t.sent).toHaveLength(length);
		});

		it('that WEEX itself cancels is not called too old', async () => {
			const t = await limit({ status: 'CANCELED' });
			await t.tick();
			expect(t.position().status).toBe('CANCELLED');
			expect(t.sent.at(-1)).toMatch(/entry order canceled/);
		});

		it('that fills in full is not called a part', async () => {
			const t = await limit();
			t.price('RIVER', 1);
			await t.tick();
			expect(t.position().status).toBe('OPEN');
			expect(t.sent.join('\n')).not.toMatch(/only .* filled/);
		});

		it('keeps its own price when the owner holds more of the coin', async () => {
			const t = await limit();
			await t.exchange.placeEntry({
				symbol: LONG[0],
				side: LONG[1],
				qty: '50',
				type: 'MARKET',
				stopPrice: '0.5',
				clientOrderId: 'by-hand'
			});
			t.price('RIVER', 1);
			await t.tick();
			expect((await t.exchange.position(...LONG))!.entryPrice).toBeGreaterThan(
				1.03
			);
			expect(Number(t.position().entryPrice)).toBe(1);
		});

		it('that fills and hits its stop between two checks is closed', async () => {
			const t = await limit();
			t.price('RIVER', 1);
			await t.exchange.order(LONG[0], t.id);
			t.price('RIVER', 0.9);
			await t.exchange.position(...LONG);
			await t.tick();
			expect(t.position().status).toBe('CLOSED');
			expect(t.sent.at(-1)).toMatch(/🩸[^]*Result/);
			expect(t.sent.at(-1)).not.toMatch(/after fees ·/);
		});

		describe('that filled only in part', () => {
			const filled = { executedQty: 40, avgPrice: 1 };
			const stop = { id: 's', clientId: '', symbol: LONG[0], trigger: 0.9 };

			const partly = async (hasStop: boolean) => {
				const t = await limit({ status: 'NEW', ...filled });
				const order = jest.spyOn(t.exchange, 'order');
				jest
					.spyOn(t.exchange, 'findStopLoss')
					.mockResolvedValue(hasStop ? stop : null);
				jest
					.spyOn(t.exchange, 'position')
					.mockResolvedValue({ size: 40, entryPrice: 1 });
				const cancel = jest
					.spyOn(t.exchange, 'cancelOrder')
					.mockImplementation(async () => {
						order.mockResolvedValue({ status: 'CANCELED', ...filled });
					});
				return { ...t, cancel };
			};

			it('waits for the rest and says so', async () => {
				const t = await partly(true);
				t.price('RIVER', 1.05);
				for (let check = 0; check < 30; check++) await t.tick();
				expect(t.cancel).not.toHaveBeenCalled();
				expect(t.position().status).toBe('PENDING');
				expect(t.sent.at(-1)).toMatch(/RIVERUSDT.*part/);
			});

			it('is managed when the price runs away from it', async () => {
				const t = await partly(true);
				t.price('RIVER', 1.11);
				await t.tick();
				expect(t.position().status).toBe('OPEN');
				expect(t.sent.join('\n')).toMatch(/only 40 of 98\.5 filled.*cancelled/);
				expect(Number(t.position().qty)).toBe(40);
				expect(t.takes().reduce((sum, [, qty]) => sum + qty, 0)).toBe(40);
			});

			it('is named once although the check fails again and again', async () => {
				const t = await partly(true);
				jest
					.spyOn(t.exchange, 'findStopLoss')
					.mockRejectedValue(new Error('HTTP 500'));
				t.price('RIVER', 1.11);
				age(t, 61);
				for (let check = 0; check < 10; check++) await t.tick();
				expect(t.position().status).toBe('PENDING');
				expect(t.sent.join('\n').match(/the limit is cancelled/g)).toHaveLength(
					1
				);
			});

			it('gets a stop at once when WEEX has not set one', async () => {
				const t = await partly(false);
				t.price('RIVER', 1.05);
				await t.tick();
				expect(t.position().status).toBe('PENDING');
				await t.tick();
				expect(t.position().status).toBe('OPEN');
				expect(t.stops()).toHaveLength(1);
			});
		});
	});

	describe('coins the user adds by hand', () => {
		const added = async () => {
			const t = await opened();
			await t.exchange.placeEntry({
				symbol: LONG[0],
				side: LONG[1],
				qty: '50',
				type: 'MARKET',
				stopPrice: '0.5',
				clientOrderId: 'by-hand'
			});
			return t;
		};

		it('are named, the bot does not manage them', async () => {
			const t = await added();
			await t.tick();
			const { qty, remainingQty } = t.position();
			expect(remainingQty).toBe(qty);
			expect(t.sent.at(-1)).toContain(`WEEX holds ${Number(qty) + 50}`);
			expect(t.sent.at(-1)).toContain(`opened only ${qty}`);
		});

		it('do not hide that everything is sold', async () => {
			const t = await added();
			t.price('RIVER', 0.45);
			await t.tick();
			expect(t.position().status).toBe('CLOSED');
			expect(t.takes()).toHaveLength(0);
			expect(t.sent.at(-1)).toMatch(/Result[^]*~/);
		});

		it('are not sold when the stop is gone', async () => {
			const t = await added();
			for (const stop of t.stops()) await t.exchange.cancelAlgo(stop.id);
			t.price('RIVER', 0.89);
			const close = jest.spyOn(t.exchange, 'closePosition');
			for (let check = 0; check < 4; check++) await t.tick();
			expect(close).not.toHaveBeenCalled();
			expect(t.stops()).toHaveLength(0);
			expect(t.sent.at(-1)).toMatch(/no stop on WEEX.*by hand/);
		});
	});

	describe('a part that closed', () => {
		it('is shown with the price it was really sold at', async () => {
			const t = await opened();
			t.price('RIVER', 1.1);
			await t.exchange.position(...LONG);
			t.price('RIVER', 1.15);
			await t.tick();
			expect(t.sent.at(-1)).toMatch(/1\.1\b/);
			expect(t.sent.at(-1)).not.toMatch(/1\.15/);
		});

		it('is counted by an estimate only after several checks', async () => {
			const t = await opened();
			jest.spyOn(t.exchange, 'fills').mockRejectedValue(new Error('no fills'));
			t.price('RIVER', 1.1);
			for (let check = 1; check < 12; check++) await t.tick();
			expect(t.position().status).toBe('OPEN');
			expect(t.position().remainingQty).toBe(t.position().qty);
			await t.tick();
			expect(t.position().status).toBe('TP1_HIT');
			expect(t.sent.at(-1)).toMatch(/~/);
		});

		it('is not sold twice when WEEX shows no fills', async () => {
			const t = await opened();
			jest.spyOn(t.exchange, 'fills').mockRejectedValue(new Error('no fills'));
			const close = jest.spyOn(t.exchange, 'closePosition');
			await t.update(1, { partial: true });
			for (let check = 0; check < 14; check++) await t.tick();
			const { qty, remainingQty } = t.position();
			expect(Number(remainingQty) / Number(qty)).toBeCloseTo(0.6, 1);
			expect(close).toHaveBeenCalledTimes(1);
		});

		it('does not speak of breakeven when it closed at a loss', async () => {
			const t = await opened();
			t.price('RIVER', 0.95);
			await t.exchange.closePosition(...LONG, '30');
			await t.tick();
			expect(Number(t.position().remainingQty)).toBeLessThan(70);
			expect(t.position().status).toBe('OPEN');
			expect(t.sent.at(-1)).not.toMatch(/breakeven|entry, the stop/);
			expect(t.stops()[0].trigger).toBe(0.9);
		});

		it('is booked at the last price when WEEX never shows the fill', async () => {
			const t = await opened();
			jest.spyOn(t.exchange, 'fills').mockResolvedValue([]);
			t.price('RIVER', 1.1);
			await t.tick();
			expect(t.position().status).toBe('OPEN');
			for (let check = 0; check < 40; check++) await t.tick();
			const { status, remainingQty, qty, pnlUsd } = t.position();
			expect(status).toBe('TP1_HIT');
			const closed = Number(qty) - Number(remainingQty);
			expect(Number(pnlUsd)).toBeCloseTo(0.1 * closed - 0.0008 * 2.1 * closed);
			expect(t.sent.at(-1)).toContain('~');
		});

		it('of a take does not close a planned part twice', async () => {
			const t = await opened();
			const close = jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValue(new Error('WEEX is busy'));
			t.price('RIVER', 1.05);
			await t.update(1, { partial: true, percent: 10 });
			// The first take is cancelled for the part, the second one fills
			t.price('RIVER', 1.2);
			for (let check = 0; check < 3; check++) await t.tick();
			expect(t.position().status).toBe('TP1_HIT');
			expect(t.orders('CLOSE')).toHaveLength(1);
			close.mockRestore();
			const { remainingQty } = t.position();
			for (let check = 0; check < 14; check++) await t.tick();
			expect(t.orders('CLOSE')).toHaveLength(1);
			expect(t.orders('CLOSE')[0]!.status).toBe('FILLED');
			expect(Number(t.position().remainingQty)).toBeLessThan(
				Number(remainingQty)
			);
		});

		it('is not sold again when only the fills show the sale', async () => {
			const t = await opened();
			const real = t.exchange.closePosition.bind(t.exchange);
			const close = jest
				.spyOn(t.exchange, 'closePosition')
				.mockImplementationOnce(async (...args) => {
					await real(...args);
					throw new Error('no answer');
				});
			jest.spyOn(t.exchange, 'findOrder').mockResolvedValue(null);
			await t.update(1, { partial: true });
			for (let check = 0; check < 3; check++) await t.tick();
			expect(close).toHaveBeenCalledTimes(1);
			expect(Number(t.position().remainingQty)).toBe(59.1);
			expect(t.orders('CLOSE')[0]!.exchangeOrderId).toBeTruthy();
		});

		it('is sold even when another part of the same size was sold', async () => {
			const t = await opened();
			let now = Date.now();
			jest.spyOn(Date, 'now').mockImplementation(() => (now += 10));
			const real = t.exchange.closePosition.bind(t.exchange);
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new Error('HTTP 502'))
				.mockImplementationOnce(async (...args) => {
					await real(...args);
					throw new Error('no answer');
				});
			await t.update(1, { partial: true, percent: 30 });
			await t.update(1, { partial: true, percent: 30 });
			for (let check = 0; check < 5; check++) await t.tick();
			expect((await t.exchange.position(...LONG))!.size).toBe(39.5);
		});

		it.each([1, 2])(
			'is not sold again while only the size shows the sale for %s checks',
			async checks => {
				const t = await opened();
				const sell = t.exchange.closePosition.bind(t.exchange);
				const read = t.exchange.fills.bind(t.exchange);
				const find = t.exchange.findOrder.bind(t.exchange);
				let late = true;
				const close = jest
					.spyOn(t.exchange, 'closePosition')
					.mockImplementationOnce(async (...args) => {
						await sell(...args);
						throw new Error('no answer');
					});
				jest
					.spyOn(t.exchange, 'findOrder')
					.mockImplementation(async (...args) => (late ? null : find(...args)));
				jest
					.spyOn(t.exchange, 'fills')
					.mockImplementation(async (...args) =>
						(await read(...args)).filter(fill => !late || fill.side === 'BUY')
					);
				await t.update(1, { partial: true, percent: 40 });
				for (let check = 0; check < checks; check++) await t.tick();
				late = false;
				for (let check = 0; check < 3; check++) await t.tick();
				expect(close).toHaveBeenCalledTimes(1);
				expect(Number(t.position().remainingQty)).toBe(59.1);
			}
		);

		it('is still sold when the owner sold another size by hand', async () => {
			const t = await opened();
			jest
				.spyOn(t.exchange, 'closePosition')
				.mockRejectedValueOnce(new Error('no answer'));
			await t.update(1, { partial: true });
			await t.exchange.closePosition(...LONG, '10');
			for (let check = 0; check < 3; check++) await t.tick();
			expect(Number(t.position().remainingQty)).toBeCloseTo(49.1);
		});

		it('is not closed once more when all of it was sold', async () => {
			const t = await opened();
			await t.update(1, { partial: true, percent: 30 });
			for (let check = 0; check < 3; check++) await t.tick();
			expect(t.orders('CLOSE')).toHaveLength(1);
		});

		it('needs no word when the owner turns breakeven off meanwhile', async () => {
			const t = await opened();
			t.price('RIVER', 1.1);
			await t.exchange.position(...LONG);
			t.price('RIVER', 0.99);
			await t.tick();
			expect(t.position().status).toBe('OPEN');
			t.prisma.channel.rows[0]!.breakevenAfterTp1 = false;
			const { length } = t.sent;
			await t.tick();
			expect(t.position().status).toBe('TP1_HIT');
			expect(t.sent).toHaveLength(length);
		});

		it('does not move the stop when the channel does not want it', async () => {
			const t = await opened();
			t.prisma.channel.rows[0]!.breakevenAfterTp1 = false;
			t.price('RIVER', 1.1);
			await t.tick();
			expect(t.position().status).toBe('TP1_HIT');
			expect(t.stops()[0].trigger).toBe(0.9);
		});

		it('says once that breakeven has to wait, and then that it is set', async () => {
			const t = await opened();
			t.price('RIVER', 1.1);
			await t.exchange.position(...LONG);
			t.price('RIVER', 0.99);
			await t.tick();
			expect(t.sent.at(-1)).toMatch(/moves to breakeven when it returns/);
			await t.tick();
			expect(t.position().status).toBe('OPEN');
			expect(t.sent.at(-1)).toMatch(/⚠️ RIVERUSDT: the price is back/);
			t.price('RIVER', 1.02);
			await t.tick();
			expect(t.position().status).toBe('TP1_HIT');
			expect(t.sent.at(-1)).toMatch(/🛡 RIVERUSDT: stop moved to breakeven 1/);
		});
	});

	it('still sees a take while the stops and takes can not be read', async () => {
		const t = await opened();
		jest
			.spyOn(t.exchange, 'waitingOrders')
			.mockRejectedValue(new Error('no list'));
		t.price('RIVER', 1.1);
		for (let check = 0; check < 3; check++) await t.tick();
		expect(t.position().status).toBe('TP1_HIT');
		expect(t.stops()[0].trigger).toBeGreaterThan(1);
		expect(t.sent.at(-1)).toMatch(/stops and takes.*no list/i);
	});

	it('speaks about a failed check only when it fails again and again', async () => {
		const t = await opened();
		const before = t.sent.length;
		const live = jest
			.spyOn(t.exchange, 'positions')
			.mockRejectedValue(new Error('WEEX is down'));
		await t.tick();
		await t.tick();
		expect(t.sent).toHaveLength(before);
		await t.tick();
		expect(t.sent.at(-1)).toContain('WEEX is down');
		live.mockRestore();
		for (let check = 0; check < 11; check++) await t.tick();
		expect(t.sent.at(-1)).toContain('WEEX is down');
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.sent.at(-1)).toContain('works again');
		const { length } = t.sent;
		await t.tick();
		expect(t.sent).toHaveLength(length);
	});

	it('speaks about the same trouble again after the all-clear', async () => {
		const t = await opened();
		for (const _ of ['first', 'second']) {
			const live = jest
				.spyOn(t.exchange, 'positions')
				.mockRejectedValue(new Error('WEEX is down'));
			for (let check = 0; check < 5; check++) await t.tick();
			expect(t.sent.at(-1)).toContain('WEEX is down');
			live.mockRestore();
			for (let check = 0; check < 12; check++) await t.tick();
			expect(t.sent.at(-1)).toContain('works again');
		}
	});

	it('gives no all-clear while WEEX fails on and off', async () => {
		const t = await opened();
		const read = t.exchange.waitingOrders.bind(t.exchange);
		let calls = 0;
		jest.spyOn(t.exchange, 'waitingOrders').mockImplementation(async () => {
			if (calls++ % 6 < 4) throw new Error('fetch failed');
			return read();
		});
		for (let check = 0; check < 60; check++) await t.tick();
		const said = t.sent.join('\n');
		expect(said.match(/takes failed/g)).toHaveLength(1);
		expect(said).not.toMatch(/works again/);
	});

	it('closes by market at once although WEEX refuses a take', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		const place = t.exchange.placeTakeProfit.bind(t.exchange);
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockImplementation(async order => {
				if (Number(order.triggerPrice) === 1.3) throw new Error('refused');
				return place(order);
			});
		for (let check = 0; check < 14; check++) await t.tick();
		jest
			.spyOn(t.exchange, 'closePosition')
			.mockRejectedValueOnce(new Error('HTTP 500'));
		await t.update(1, { action: 'CLOSE' });
		for (let check = 0; check < 2; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
	});

	it('goes on closing at every check while WEEX is away', async () => {
		const t = await opened();
		const close = jest.spyOn(t.exchange, 'closePosition');
		for (let n = 0; n < 6; n++) close.mockRejectedValueOnce(new Error('away'));
		await t.update(1, { action: 'CLOSE' });
		for (let check = 0; check < 7; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
	});

	it('sends a market close again when WEEX cancelled it unfilled', async () => {
		const t = await opened();
		const real = t.exchange.order.bind(t.exchange);
		jest
			.spyOn(t.exchange, 'order')
			.mockImplementation(async (symbol, id) =>
				id === 'empty'
					? { status: 'CANCELED', executedQty: 0, avgPrice: 0 }
					: real(symbol, id)
			);
		jest.spyOn(t.exchange, 'closePosition').mockResolvedValueOnce('empty');
		await t.update(1, { action: 'CLOSE' });
		for (let check = 0; check < 2; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(t.sent.join('\n')).toMatch(/nothing filled.*sends it again/);
	});

	it('goes on when WEEX does not know a close any more', async () => {
		const t = await opened();
		jest
			.spyOn(t.exchange, 'order')
			.mockRejectedValue(new Error('no such order'));
		const close = jest
			.spyOn(t.exchange, 'closePosition')
			.mockResolvedValueOnce('unknown');
		await t.update(1, { action: 'CLOSE' });
		for (let check = 0; check < 5; check++) await t.tick();
		expect(close).toHaveBeenCalledTimes(1);
		expect(t.sent.join('\n')).not.toMatch(/failed/);
	});

	it('asks about a filled close only once', async () => {
		const t = await opened();
		await t.update(1, { partial: true });
		await t.tick();
		const order = jest.spyOn(t.exchange, 'order');
		for (let check = 0; check < 5; check++) await t.tick();
		expect(order).not.toHaveBeenCalled();
	});

	it('still watches the price after it has put a missing stop back', async () => {
		const t = await opened();
		await t.exchange.cancelAlgo(t.stops()[0].id);
		for (let check = 0; check < 2; check++) await t.tick();
		await t.exchange.cancelAlgo(t.stops()[0].id);
		t.price('RIVER', 0.89);
		for (let check = 0; check < 4; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
	});

	it('sells a take again when WEEX cancelled its market sale unfilled', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		const place = jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValue(new Error('HTTP 502'));
		await t.signal({ targets: [1.1, 1.2] });
		await t.tick();
		place.mockRestore();
		// The paper exchange answers CANCELED for an id it does not know
		jest.spyOn(t.exchange, 'closePosition').mockResolvedValueOnce('empty');
		t.price('RIVER', 1.11);
		for (let check = 0; check < 4; check++) await t.tick();
		expect(t.position().status).toBe('TP1_HIT');
	});

	it('closes the rest at once when a stop fired in part and the fills are late', async () => {
		const t = await opened();
		const [stop] = t.stops();
		t.price('RIVER', 0.895);
		await t.exchange.cancelAlgo(stop.id);
		await t.exchange.closePosition(...LONG, '59.1');
		jest.spyOn(t.exchange, 'fills').mockRejectedValue(new Error('HTTP 503'));
		for (let check = 0; check < 2; check++) await t.tick();
		expect(await t.exchange.position(...LONG)).toBeNull();
	});

	it('shows the first take and what waits after it', async () => {
		const t = await opened();
		t.price('RIVER', 1.1);
		await t.tick();
		const text = t.sent.at(-1)!;
		expect(text).toMatch(/^🎯 <b>LONG RIVER<\/b> · <b>\+\$3\.\d\d<\/b>/);
		expect(text).toMatch(
			/🎯 <code>1\.3\s*<[^]*🎯 <code>1\.2\s*<[^]*✅ <code>1\.1\s*<[^]*sold 40%[^]*🛡 <code>1\.\d+<\/code>\s+stop, breakeven[^]*🔵/
		);
		expect(text.match(/🎯 <code>/g)).toHaveLength(2);
	});

	it('shows every sale of a closed trade, they add up to the result', async () => {
		const t = await opened();
		for (const price of [1.1, 1.2, 1.3]) {
			t.price('RIVER', price);
			await t.tick();
		}
		const text = t.sent.at(-1)!;
		expect(text.match(/✅/g)).toHaveLength(3);
		const [total, ...parts] = [...text.matchAll(/\+\$(\d+\.\d\d)/g)].map(
			match => Number(match[1])
		);
		expect(parts.reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(total!, 1);
		expect(Number(t.position().pnlUsd)).toBeCloseTo(total!, 2);
	});

	it('leaves a take alone that the owner removed', async () => {
		const t = await opened();
		const [take] = t.orders('TAKE_PROFIT');
		await t.exchange.cancelAlgo(take!.exchangeOrderId);
		for (let check = 0; check < 5; check++) await t.tick();
		expect(t.takes()).toHaveLength(2);
	});

	it('does not place one stop after another when WEEX never lists it', async () => {
		const t = await opened();
		const list = jest.spyOn(t.exchange, 'waitingOrders').mockResolvedValue([]);
		const find = jest.spyOn(t.exchange, 'findStopLoss').mockResolvedValue(null);
		const place = jest.spyOn(t.exchange, 'placeStopLoss');
		for (let check = 0; check < 36; check++) await t.tick();
		expect(place).toHaveBeenCalledTimes(3);
		list.mockRestore();
		find.mockRestore();
		await t.tick();
		for (const stop of t.stops()) await t.exchange.cancelAlgo(stop.id);
		for (let check = 0; check < 2; check++) await t.tick();
		expect(t.stops()).toHaveLength(1);
	});

	it('closes the rest when the market order filled only in part', async () => {
		const t = await opened();
		const close = t.exchange.closePosition.bind(t.exchange);
		jest
			.spyOn(t.exchange, 'closePosition')
			.mockImplementationOnce((symbol, side, qty) =>
				close(symbol, side, String(Number(qty) - 30))
			);
		await t.update(1, { action: 'CLOSE' });
		for (let check = 0; check < 3; check++) await t.tick();
		expect(t.position().status).toBe('CLOSED');
		expect(await t.exchange.position(...LONG)).toBeNull();
	});

	it('does not pile up closes while WEEX refuses them', async () => {
		const t = await opened();
		await t.exchange.cancelAlgo(t.stops()[0].id);
		jest
			.spyOn(t.exchange, 'closePosition')
			.mockRejectedValue(new Error('WEEX is busy'));
		t.price('RIVER', 0.89);
		for (let check = 0; check < 8; check++) await t.tick();
		expect(t.orders('CLOSE')).toHaveLength(1);
		expect(t.sent.at(-1)).toMatch(/not closed by market.*WEEX is busy/);
	});

	it('counts a close by its own price, not by the one a moment later', async () => {
		const t = await opened();
		t.price('RIVER', 0.9);
		await t.exchange.position(...LONG);
		t.price('RIVER', 1.05);
		await t.tick();
		const { status, pnlUsd } = t.position();
		expect(status).toBe('CLOSED');
		expect(Number(pnlUsd)).toBeCloseTo(-10, 0);
		expect(t.sent.at(-1)).toMatch(/🩸[^]*0\.9\b[^]*after fees · /);
	});

	it('remembers the wanted stop when the price of the one on WEEX is unknown', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		const { id } = (await t.exchange.findStopLoss(...LONG))!;
		jest
			.spyOn(t.exchange, 'findStopLoss')
			.mockResolvedValue({ id, clientId: '', symbol: LONG[0], trigger: 0 });
		jest
			.spyOn(t.exchange, 'moveStop')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.tick();
		expect(t.sent.join('\n')).toMatch(/could not set the stop to 0\.9/);
		expect(Number(t.position().stopPrice)).toBe(0.9);
	});

	it('keeps the price of its stop when WEEX does not name one', async () => {
		const t = await opened();
		const waiting = await t.exchange.waitingOrders();
		jest
			.spyOn(t.exchange, 'waitingOrders')
			.mockResolvedValue(
				waiting.map(item =>
					item.id === t.position().slOrderId ? { ...item, trigger: 0 } : item
				)
			);
		await t.tick();
		expect(Number(t.position().stopPrice)).toBe(0.9);
	});

	it('sets the stop the author moved before the fill, even at the second try', async () => {
		const t = await desk();
		t.price('RIVER', 1.1);
		await t.signal({ entry: 1, targets: [1.2] });
		await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
		jest
			.spyOn(t.exchange, 'moveStop')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		t.price('RIVER', 1);
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.stops()[0].trigger).toBe(0.9);
		expect(t.sent.at(-1)).toMatch(/🟢[^]*🛑 <code>0\.9\b(?!5)/);
		await t.tick();
		expect(t.stops()[0].trigger).toBe(0.95);
	});

	it('takes the signal stop when the moved one is past the price', async () => {
		const t = await desk();
		t.price('RIVER', 1.1);
		await t.signal({ entry: 1, targets: [1.2] });
		await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
		t.price('RIVER', 1);
		await t.exchange.order(LONG[0], t.position().entryOrderId);
		t.price('RIVER', 0.94);
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.stops()[0].trigger).toBe(0.9);
		expect(Number(t.position().stopPrice)).toBe(0.9);
		expect(t.sent.join('\n')).toMatch(
			/0\.95 is already past.*signal stop 0\.9/
		);
	});

	it('says once that the moved stop is past the price', async () => {
		const t = await desk();
		t.price('RIVER', 1.1);
		await t.signal({ entry: 1, targets: [1.2] });
		await t.update(1, { action: 'MOVE_STOP', price: 0.95 });
		t.price('RIVER', 1);
		await t.exchange.order(LONG[0], t.position().entryOrderId);
		jest
			.spyOn(t.exchange, 'findStopLoss')
			.mockRejectedValue(new Error('HTTP 500'));
		for (let check = 0; check < 6; check++) {
			t.price('RIVER', 0.94 - check / 1000);
			await t.tick();
		}
		expect(t.sent.join('\n').match(/0\.95 is already past/g)).toHaveLength(1);
	});

	it('never takes the stop of an edit it refused', async () => {
		const t = await desk();
		t.price('RIVER', 1.1);
		await t.signal({ entry: 1, stop: 0.96, targets: [1.2] });
		await t.prisma.signal.update({ where: { id: 1 }, data: { stop: 0.5 } });
		await t.update(1, { action: 'MOVE_STOP', price: 0.5 }, 0.96);
		expect(t.sent.at(-1)).toMatch(/stays at 0\.96/);
		t.price('RIVER', 1);
		await t.exchange.order(LONG[0], t.position().entryOrderId);
		const live = await t.exchange.position(...LONG);
		// The last price dips under the stop, WEEX counts by the mark price
		jest.spyOn(t.exchange, 'position').mockResolvedValue(live);
		jest.spyOn(t.exchange, 'lastPrice').mockResolvedValue(0.955);
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.stops()[0].trigger).toBe(0.96);
	});

	it('puts the stop back when it disappears from WEEX', async () => {
		const t = await opened();
		await t.exchange.cancelAlgo(t.stops()[0].id);
		await t.tick();
		expect(t.stops()).toHaveLength(0);
		await t.tick();
		expect(t.stops()).toHaveLength(1);
		expect(t.stops()[0].trigger).toBe(0.9);
		expect(t.sent.some(text => /stop/i.test(text))).toBe(true);
	});

	it('shows the stop that was really set in the fill message', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal({ stop: 0.90004 });
		await t.tick();
		const text = t.sent.find(item => item.includes('🟢'))!;
		expect(text).toMatch(/🛑 <code>0\.9\b/);
		expect(text).not.toContain('0.90004');
	});

	it('shows what the trade loses at its stop after the real fill', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		t.price('RIVER', 1.01);
		jest
			.spyOn(t.exchange, 'position')
			.mockResolvedValue({ size: 98.5, entryPrice: 1.01 });
		await t.tick();
		const text = t.sent.find(item => item.includes('🟢'))!;
		// 98.5 * 0.11 and the fees of both sides
		expect(text).toMatch(/🛑 <code>0\.9\s*<\/code>\s+−\$10\.99/);
	});

	it('keeps the take numbers of the signal when one take fails', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValueOnce(new Error('WEEX is busy'));
		await t.tick();
		const text = t.sent.find(item => item.includes('🟢'))!;
		expect(text).toMatch(/🎯 <code>1\.2\s*<\/code>\s+\+\$5\./);
	});

	it('manages a position whose coin WEEX removed from the API list', async () => {
		const t = await desk();
		t.price('RIVER', 1);
		await t.signal();
		const info = (await t.exchange.symbolInfo('RIVERUSDT'))!;
		jest.spyOn(t.exchange, 'symbolInfo').mockResolvedValue(null);
		jest.spyOn(t.exchange, 'manualInfo').mockResolvedValue(info);
		await t.tick();
		expect(t.position().status).toBe('OPEN');
		expect(t.takes()).toHaveLength(3);
	});
});
