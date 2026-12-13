import {
	markets,
	scaleOf,
	scalePrice,
	scaleSignal
} from '../src/trading/symbols';

describe('markets', () => {
	it('tries the plain contract first, then the 1000 and 1M ones', () => {
		expect(markets('PEPE')).toEqual([
			{ symbol: 'PEPEUSDT', scale: 1 },
			{ symbol: '1000PEPEUSDT', scale: 1000 },
			{ symbol: '1MPEPEUSDT', scale: 1_000_000 }
		]);
	});

	it('drops the prefix when the author already wrote it', () => {
		expect(markets('1000XEC')).toContainEqual({
			symbol: 'XECUSDT',
			scale: 0.001
		});
		expect(markets('1000XEC')[0]).toEqual({ symbol: '1000XECUSDT', scale: 1 });
	});
});

describe('scaling', () => {
	it('finds the scale of a contract for a coin', () => {
		expect(scaleOf('1000BONKUSDT', 'BONK')).toBe(1000);
		expect(scaleOf('BONKUSDT', 'BONK')).toBe(1);
		expect(scaleOf('OTHERUSDT', 'BONK')).toBe(1);
	});

	it('scales prices without float noise', () => {
		expect(scalePrice(0.00001234, 1000)).toBe(0.01234);
		expect(scalePrice(0.000003, 1_000_000)).toBe(3);
	});

	it('scales every price of a signal', () => {
		expect(
			scaleSignal(
				{
					kind: 'signal',
					symbol: 'PEPE',
					side: 'LONG',
					entry: null,
					stop: 0.0000095,
					targets: [0.0000105, 0.000011]
				},
				1000
			)
		).toMatchObject({ entry: null, stop: 0.0095, targets: [0.0105, 0.011] });
	});
});
