import Decimal from 'decimal.js';
import {
	netPnl,
	roundStop,
	settleFromFills,
	lastExit,
	breakevenPrice,
	formatQty,
	chooseLeverage,
	marginBudget,
	maxSafeLeverage,
	pnl,
	positionSize,
	roundDown,
	splitQty,
	stepFromPrecision,
	riskAmount,
	parseTopicRisk,
	percentQty,
	takesLeft,
	cutTakes,
	takeSplit
} from '../src/risk/risk';

describe('positionSize', () => {
	it('matches the PHAROS calculation from the chat', () => {
		const { qty } = positionSize({
			entry: 0.7162,
			stop: 0.69,
			riskUsd: 15,
			feeRate: 0.00055,
			qtyStep: 1,
			minQty: 1
		});
		expect(qty.toNumber()).toBe(556);
	});

	it('never risks more than the limit after rounding', () => {
		const { lossAtStop } = positionSize({
			entry: 1688,
			stop: 1697.5,
			riskUsd: 2,
			feeRate: 0.0008,
			qtyStep: 0.001,
			minQty: 0.001
		});
		expect(lossAtStop.lte(2)).toBe(true);
	});

	it('reports too small size instead of rounding up', () => {
		const result = positionSize({
			entry: 60000,
			stop: 59000,
			riskUsd: 1,
			feeRate: 0.0008,
			qtyStep: 0.001,
			minQty: 0.001
		});
		expect(result.tooSmall).toBe(true);
	});

	it('throws when stop equals entry', () => {
		expect(() =>
			positionSize({
				entry: 1,
				stop: 1,
				riskUsd: 1,
				feeRate: 0,
				qtyStep: 1,
				minQty: 1
			})
		).toThrow();
	});
});

describe('leverage', () => {
	it('keeps liquidation behind the stop', () => {
		expect(maxSafeLeverage(100, 98)).toBe(28);
		expect(maxSafeLeverage(100, 90)).toBe(6);
	});

	it('picks the lowest leverage that fits the margin budget', () => {
		const result = chooseLeverage({
			entry: 0.7162,
			stop: 0.69,
			qty: 556,
			availableUsd: 100,
			maxMarginShare: 0.3,
			maxLeverage: 20
		});
		expect(result).toMatchObject({ ok: true, leverage: 14 });
	});

	it('takes more leverage so margin is left for other positions', () => {
		const result = chooseLeverage({
			entry: 47700,
			stop: 46700,
			qty: 0.027,
			availableUsd: 1000,
			maxMarginShare: 0.3,
			maxLeverage: 200,
			freeSlots: 10
		});
		expect(result).toMatchObject({ ok: true, leverage: 15 });
		if (result.ok) expect(result.margin.toNumber()).toBeLessThan(90);
	});

	it('gives the last free slots a bigger share', () => {
		expect(marginBudget(700, 0.3, 7).toNumber()).toBe(90);
		expect(marginBudget(700, 0.3, 1).toNumber()).toBe(210);
	});

	it('still refuses when the stop is too close to liquidation', () => {
		const result = chooseLeverage({
			entry: 100,
			stop: 90,
			qty: 30,
			availableUsd: 1000,
			maxMarginShare: 0.3,
			maxLeverage: 200,
			freeSlots: 10
		});
		expect(result.ok).toBe(false);
	});

	it('refuses when margin does not fit', () => {
		const result = chooseLeverage({
			entry: 0.7162,
			stop: 0.69,
			qty: 556,
			availableUsd: 20,
			maxMarginShare: 0.3,
			maxLeverage: 20
		});
		expect(result.ok).toBe(false);
	});
	it('splits $298 into six $10 trades with low leverage', () => {
		let available = 298;
		const leverages: number[] = [];
		for (const stop of [99, 98, 97, 95, 92, 98.5]) {
			const size = positionSize({
				entry: 100,
				stop,
				riskUsd: 10,
				feeRate: 0.0008,
				qtyStep: 0.001,
				minQty: 0.001
			});
			const result = chooseLeverage({
				entry: 100,
				stop,
				qty: size.qty,
				availableUsd: available,
				maxMarginShare: 1,
				maxLeverage: 20,
				freeSlots: 6 - leverages.length
			});
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			leverages.push(result.leverage);
			available -= result.margin.toNumber();
		}
		expect(Math.max(...leverages)).toBeLessThanOrEqual(20);
		expect(available).toBeGreaterThan(0);
	});

	it('skips a 0.5% stop at x20 because its slot is too small', () => {
		const size = positionSize({
			entry: 100,
			stop: 99.5,
			riskUsd: 10,
			feeRate: 0.0008,
			qtyStep: 0.001,
			minQty: 0.001
		});
		const result = chooseLeverage({
			entry: 100,
			stop: 99.5,
			qty: size.qty,
			availableUsd: 298,
			maxMarginShare: 1,
			maxLeverage: 20,
			freeSlots: 6
		});
		expect(result.ok).toBe(false);
	});
});

describe('takes', () => {
	it('uses channel rules 40/30/20/10 and 40/30/30', () => {
		expect(takeSplit(4)).toEqual([40, 30, 20, 10]);
		expect(takeSplit(3)).toEqual([40, 30, 30]);
	});

	it('splits quantity on lot step and keeps the total', () => {
		const parts = splitQty(556, [40, 30, 20, 10], 1, 1);
		expect(parts.map(p => p.toNumber())).toEqual([222, 166, 111, 57]);
		expect(parts.reduce((s, p) => s.plus(p), new Decimal(0)).toNumber()).toBe(
			556
		);
	});

	it('merges parts below the minimum size', () => {
		const parts = splitQty(3, [40, 30, 20, 10], 1, 1);
		expect(parts.reduce((s, p) => s.plus(p), new Decimal(0)).toNumber()).toBe(
			3
		);
		expect(parts.every(p => p.gte(1))).toBe(true);
	});
});

describe('helpers', () => {
	it('rounds down to step', () => {
		expect(roundDown('1.23456', '0.01').toString()).toBe('1.23');
	});

	it('calculates pnl for short', () => {
		expect(pnl('SHORT', 100, 90, 2).toNumber()).toBe(20);
	});
});

describe('breakevenPrice', () => {
	it('covers fees on both sides', () => {
		expect(breakevenPrice('LONG', 100, 0.001).toNumber()).toBe(100.2);
		expect(breakevenPrice('SHORT', 100, 0.001).toNumber()).toBe(99.8);
	});
});

describe('negative quantity precision', () => {
	it('sizes in lots of 10 and formats without decimals', () => {
		const { qty } = positionSize({
			entry: 0.7162,
			stop: 0.69,
			riskUsd: 15,
			feeRate: 0.00055,
			qtyStep: stepFromPrecision(-1),
			minQty: 10
		});
		expect(qty.toNumber()).toBe(550);
		expect(formatQty(qty, -1)).toBe('550');
		expect(formatQty('0.12345', 3)).toBe('0.123');
	});
});

describe('riskAmount', () => {
	it('uses a percent of the balance when set', () => {
		expect(riskAmount({ pct: 2, usd: 50, balance: 1000 })).toBe(20);
		expect(riskAmount({ pct: 1, usd: 50, balance: 123.456 })).toBe(1.23);
	});

	it('uses fixed dollars when percent is off', () => {
		expect(riskAmount({ pct: 0, usd: 50, balance: 1000 })).toBe(50);
	});

	it('takes the topic risk over the default', () => {
		expect(riskAmount({ pct: 0, usd: 15, balance: 298, topicUsd: 8 })).toBe(8);
		expect(riskAmount({ pct: 2, usd: 15, balance: 1000, topicUsd: 8 })).toBe(8);
	});
});

describe('parseTopicRisk', () => {
	it('reads topic and dollars pairs', () => {
		expect([...parseTopicRisk('110:8')!]).toEqual([[110, 8]]);
		expect([...parseTopicRisk(' 110 : 8, 86:5.5 ')!]).toEqual([
			[110, 8],
			[86, 5.5]
		]);
		expect(parseTopicRisk('')!.size).toBe(0);
	});

	it('rejects a broken value', () => {
		expect(parseTopicRisk('110=8')).toBeNull();
		expect(parseTopicRisk('shit:8')).toBeNull();
	});
});

describe('takesLeft', () => {
	const orders = [
		{ id: 1, exchangeOrderId: 'a', price: 110, qty: 40, canceled: false },
		{ id: 2, exchangeOrderId: 'b', price: 120, qty: 30, canceled: false },
		{ id: 3, exchangeOrderId: 'c', price: 130, qty: 30, canceled: false }
	];

	it('marks nothing done before any fill', () => {
		expect(takesLeft(orders, 0).map(item => item.done)).toEqual([
			false,
			false,
			false
		]);
	});

	it('marks the first take done after its fill', () => {
		expect(takesLeft(orders, 40).map(item => item.done)).toEqual([
			true,
			false,
			false
		]);
	});

	it('counts a manual close in place of a cancelled take', () => {
		const list = takesLeft(
			[{ ...orders[0]!, canceled: true }, orders[1]!, orders[2]!],
			40
		);
		expect(list.map(item => item.done)).toEqual([false, false, false]);
	});

	it('marks the next take done after it fills too', () => {
		const list = takesLeft(
			[{ ...orders[0]!, canceled: true }, orders[1]!, orders[2]!],
			70
		);
		expect(list.map(item => item.done)).toEqual([false, true, false]);
	});

	it('keeps take numbers when a take was cut and placed again', () => {
		const list = takesLeft(
			[
				orders[0]!,
				{ ...orders[1]!, qty: 25, canceled: true },
				orders[2]!,
				{ id: 4, exchangeOrderId: 'd', price: 120, qty: 5, canceled: false }
			],
			65
		);
		expect(list.map(item => [item.id, item.index, item.done])).toEqual([
			[1, 0, true],
			[2, 1, false],
			[4, 1, false],
			[3, 2, false]
		]);
	});
});

describe('cutTakes', () => {
	const open = takesLeft(
		[
			{ id: 1, exchangeOrderId: 'a', price: 110, qty: 40, canceled: false },
			{ id: 2, exchangeOrderId: 'b', price: 120, qty: 30, canceled: false },
			{ id: 3, exchangeOrderId: 'c', price: 130, qty: 30, canceled: false }
		],
		40
	);
	const cuts = (rest: number, target: number | null = 2, minQty = 0.1) =>
		cutTakes(open, target, rest, minQty).map(cut => [
			cut.id,
			cut.left.toNumber()
		]);

	it('leaves the rest of a take that was closed only in part', () => {
		expect(cuts(42)).toEqual([[2, 12]]);
	});

	it('drops a take that was closed in full', () => {
		expect(cuts(30)).toEqual([[2, 0]]);
	});

	it('cuts the next take when more than one was closed', () => {
		expect(cuts(20)).toEqual([
			[2, 0],
			[3, 20]
		]);
	});

	it('cuts the take the author named first', () => {
		expect(cuts(50, 3)).toEqual([[3, 20]]);
	});

	it('leaves takes alone when coins without a take cover the close', () => {
		expect(cuts(60)).toEqual([]);
	});

	it('drops a rest below the exchange minimum', () => {
		expect(cuts(30.05)).toEqual([[2, 0]]);
	});
});

describe('netPnl', () => {
	it('takes entry and exit fees out of a loss', () => {
		expect(netPnl('LONG', 100, 99.5, 10, 0.0008).toNumber()).toBeCloseTo(
			-6.596,
			6
		);
	});

	it('takes fees out of a short profit', () => {
		expect(netPnl('SHORT', 100, 98, 1, 0.001).toNumber()).toBeCloseTo(1.802, 6);
	});
});

describe('roundStop', () => {
	it('rounds a long stop down and a short stop up', () => {
		expect(roundStop('LONG', '1.23456', 3).toString()).toBe('1.234');
		expect(roundStop('SHORT', '1.23411', 3).toString()).toBe('1.235');
	});

	it('writes tiny prices without an exponent', () => {
		expect(roundStop('LONG', '0.00000012', 10).toString()).toBe('0.00000012');
		expect(new Decimal('0.0000002502').toString()).toBe('0.0000002502');
	});
});

describe('settleFromFills on a short with a partial take', () => {
	const short = (
		side: string,
		price: number,
		qty: number,
		commission: number,
		time: number
	) => ({
		side,
		positionSide: 'SHORT',
		price,
		qty,
		commission,
		time
	});
	const open = short('SELL', 0.1213, 4350, 0.29021025, 1);
	const take = short('BUY', 0.1201, 1740, 0.1149357, 2);
	const stop = short('BUY', 0.1216, 2610, 0.1745568, 3);

	it('counts the first take with its share of the entry fee', () => {
		const result = settleFromFills('SHORT', [open, take], 4350, 1740);
		expect(result!.total.toNumber()).toBeCloseTo(1.85698, 4);
	});

	it('matches the exchange result after the stop closes the rest', () => {
		const result = settleFromFills('SHORT', [open, take, stop], 4350);
		expect(result!.total.toNumber()).toBeCloseTo(0.725297, 5);
	});

	it('waits while the take is not in the fills yet', () => {
		expect(settleFromFills('SHORT', [open], 4350, 1740)).toBeNull();
	});

	it('takes the price of the newest closing part', () => {
		expect(lastExit('SHORT', [open, take, stop], 2610)!.toNumber()).toBe(
			0.1216
		);
		expect(lastExit('SHORT', [open, take], 1740)!.toNumber()).toBe(0.1201);
		expect(lastExit('SHORT', [open], 1740)).toBeNull();
	});
});

describe('settleFromFills', () => {
	const fill = (side: string, price: number, qty: number, commission = 0) => ({
		side,
		positionSide: 'LONG',
		price,
		qty,
		commission
	});

	it('counts the real exit and fees of a stopped long', () => {
		const result = settleFromFills(
			'LONG',
			[
				fill('BUY', 0.011611, 22110, 0.1411),
				fill('SELL', 0.01116, 12110, 0.0743),
				fill('SELL', 0.01114, 10000, 0.0613)
			],
			22110
		);
		expect(result).not.toBeNull();
		expect(result!.exit.toNumber()).toBeCloseTo(0.011151, 6);
		expect(result!.fees.toNumber()).toBeCloseTo(0.2767, 4);
		expect(result!.total.toNumber()).toBeCloseTo(-10.4483, 3);
	});

	it('counts a short the other way', () => {
		const result = settleFromFills(
			'SHORT',
			[
				{
					side: 'SELL',
					positionSide: 'SHORT',
					price: 100,
					qty: 2,
					commission: 0.1
				},
				{
					side: 'BUY',
					positionSide: 'SHORT',
					price: 90,
					qty: 2,
					commission: 0.1
				}
			],
			2
		);
		expect(result!.total.toNumber()).toBeCloseTo(19.8, 6);
	});

	it('ignores fills of the other side of a hedge', () => {
		const result = settleFromFills(
			'LONG',
			[
				fill('BUY', 100, 1),
				fill('SELL', 110, 1),
				{
					side: 'SELL',
					positionSide: 'SHORT',
					price: 50,
					qty: 5,
					commission: 0
				}
			],
			1
		);
		expect(result!.total.toNumber()).toBe(10);
	});

	it('gives up when fills do not cover the whole position', () => {
		expect(
			settleFromFills('LONG', [fill('BUY', 100, 1), fill('SELL', 110, 0.5)], 1)
		).toBeNull();
		expect(settleFromFills('LONG', [fill('SELL', 110, 1)], 1)).toBeNull();
	});
});

describe('percentQty', () => {
	it('takes the percent from what is left by default', () => {
		expect(percentQty(152.9, 91.8, 30, false).toNumber()).toBe(27.54);
	});

	it('takes the percent from the initial size when the author says so', () => {
		expect(percentQty(152.9, 91.8, 30, true).toNumber()).toBe(45.87);
	});

	it('never closes more than is left', () => {
		expect(percentQty(100, 20, 30, true).toNumber()).toBe(20);
	});
});
