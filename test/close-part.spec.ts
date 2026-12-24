import { desk, skipWaits } from './harness';

/** A LONG of 100 coins with takes of 40, 30 and 30 */
async function setup() {
	const t = await desk({ riskPerTradeUsd: 10.16 });
	t.price('RIVER', 1);
	await t.signal();
	await t.tick();
	return {
		...t,
		/** Closes a part and waits for the check that places the rest */
		async fix(...args: [number | null, number | null, boolean?]) {
			await t.trading.closePart(1, ...args);
			await t.tick();
			return Number(t.position().remainingQty);
		}
	};
}

describe('closePart', () => {
	beforeEach(() => void skipWaits());
	afterEach(() => jest.restoreAllMocks());

	it('leaves a take for the rest at the same price', async () => {
		const t = await setup();
		expect(await t.fix(25, null, true)).toBe(75);
		expect(t.takes()).toEqual([
			[1.2, 30],
			[1.3, 30],
			[1.1, 15]
		]);
		t.price('RIVER', 1.1);
		await t.tick();
		expect(Number(t.position().remainingQty)).toBe(60);
	});

	it('closes the rest of a take when the author fixes that take', async () => {
		const t = await setup();
		await t.fix(25, null, true);
		expect(await t.fix(null, 1)).toBe(60);
		expect(t.takes()).toEqual([
			[1.2, 30],
			[1.3, 30]
		]);
	});

	it('places nothing when the take was closed in full', async () => {
		const t = await setup();
		expect(await t.fix(null, 1)).toBe(60);
		expect(t.takes()).toEqual([
			[1.2, 30],
			[1.3, 30]
		]);
	});

	it('cuts the next take when the author closes more than one', async () => {
		const t = await setup();
		expect(await t.fix(50, null, true)).toBe(50);
		expect(t.takes()).toEqual([
			[1.3, 30],
			[1.2, 20]
		]);
	});

	it('closes the usual part when the rest would be too small', async () => {
		const t = await setup();
		await t.fix(null, 1);
		expect(await t.fix(null, 2)).toBe(30);
		const info = (await t.exchange.symbolInfo('RIVERUSDT'))!;
		jest
			.spyOn(t.exchange, 'symbolInfo')
			.mockResolvedValue({ ...info, minQty: 5 });
		await t.exchange.placeEntry({
			symbol: 'RIVERUSDT',
			side: 'LONG',
			qty: '3',
			type: 'MARKET',
			stopPrice: '0.9',
			clientOrderId: 'more'
		});
		t.position().remainingQty = 33;
		await t.fix(null, null);
		const live = await t.exchange.position('RIVERUSDT', 'LONG');
		expect(live!.size).toBeCloseTo(33 * 0.6);
	});

	it('warns when the rest could not be placed', async () => {
		const t = await setup();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValue(new Error('rejected'));
		expect(await t.fix(25, null, true)).toBe(75);
		expect(t.sent.at(-1)).toMatch(
			/take 15\.0 at 1\.1 is not placed \(rejected\)/
		);
	});
});
