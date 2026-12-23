import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaperExchange } from '../src/exchange/paper.exchange';
import { TradingService } from '../src/trading/trading.service';

interface Row {
	id: number;
	kind: string;
	price: number | null;
	qty: number | string;
	status: string;
	exchangeOrderId: string | null;
}

async function setup() {
	const info = {
		symbol: 'RIVERUSDT',
		pricePrecision: 4,
		quantityPrecision: 1,
		minQty: 0.1,
		maxLeverage: 50,
		takerFee: 0.0008
	};
	let price = 1;
	const exchange = new PaperExchange(
		{ symbolInfo: async () => info, lastPrice: async () => price },
		1000,
		{ stateFile: join(mkdtempSync(join(tmpdir(), 'close-')), 'state.json') }
	);
	await exchange.placeEntry({
		symbol: 'RIVERUSDT',
		side: 'LONG',
		qty: '100',
		type: 'MARKET',
		stopPrice: '0.9',
		clientOrderId: 'entry'
	});
	const orders: Row[] = [];
	for (const [index, [target, qty]] of [
		[1.1, 40],
		[1.2, 30],
		[1.3, 30]
	].entries()) {
		orders.push({
			id: index + 1,
			kind: 'TAKE_PROFIT',
			price: target!,
			qty: qty!,
			status: 'NEW',
			exchangeOrderId: await exchange.placeTakeProfit({
				symbol: 'RIVERUSDT',
				side: 'LONG',
				triggerPrice: String(target),
				qty: String(qty),
				clientOrderId: `t${index + 1}`
			})
		});
	}
	const position = {
		id: 1,
		symbol: 'RIVERUSDT',
		side: 'LONG',
		status: 'OPEN',
		qty: 100,
		remainingQty: 100
	};
	const takes = () => orders.filter(order => order.kind === 'TAKE_PROFIT');
	const prisma = {
		position: {
			findUniqueOrThrow: async () => ({
				...position,
				orders: takes().map(order => ({ ...order }))
			})
		},
		order: {
			update: async (args: { where: { id: number }; data: Partial<Row> }) =>
				Object.assign(
					orders.find(order => order.id === args.where.id)!,
					args.data
				),
			create: async (args: { data: Omit<Row, 'id'> }) => {
				const row = { ...args.data, id: orders.length + 1 };
				orders.push(row);
				return row;
			}
		}
	};
	const sent: string[] = [];
	const service = new TradingService(
		{} as never,
		prisma as never,
		exchange,
		{} as never,
		{ send: async (text: string) => void sent.push(text) } as never
	);
	const sync = async () => {
		const live = await exchange.position('RIVERUSDT', 'LONG');
		position.remainingQty = live?.size ?? 0;
		return position.remainingQty;
	};
	return {
		exchange,
		service,
		sent,
		sync,
		setPrice: (value: number) => (price = value),
		openTakes: () =>
			takes()
				.filter(order => order.status === 'NEW')
				.map(order => [Number(order.price), Number(order.qty)])
	};
}

describe('closePart', () => {
	it('places the rest of a take again at the same price', async () => {
		const t = await setup();
		await t.service.closePart(1, 25, null, true);
		expect(await t.sync()).toBe(75);
		expect(t.openTakes()).toEqual([
			[1.2, 30],
			[1.3, 30],
			[1.1, 15]
		]);
		t.setPrice(1.1);
		expect(await t.sync()).toBe(60);
	});

	it('closes the placed again rest when the author fixes that take', async () => {
		const t = await setup();
		await t.service.closePart(1, 25, null, true);
		await t.sync();
		await t.service.closePart(1, null, 1);
		expect(await t.sync()).toBe(60);
		expect(t.openTakes()).toEqual([
			[1.2, 30],
			[1.3, 30]
		]);
	});

	it('does not place anything when the take was closed in full', async () => {
		const t = await setup();
		await t.service.closePart(1, null, 1);
		expect(await t.sync()).toBe(60);
		expect(t.openTakes()).toEqual([
			[1.2, 30],
			[1.3, 30]
		]);
	});

	it('cuts the next take when the author closes more than one', async () => {
		const t = await setup();
		await t.service.closePart(1, 50, null, true);
		expect(await t.sync()).toBe(50);
		expect(t.openTakes()).toEqual([
			[1.3, 30],
			[1.2, 20]
		]);
	});

	it('puts the take back when the market close fails', async () => {
		const t = await setup();
		jest
			.spyOn(t.exchange, 'closePosition')
			.mockRejectedValue(new Error('WEEX is down'));
		await expect(t.service.closePart(1, 25, null, true)).rejects.toThrow(
			'WEEX is down'
		);
		expect(t.openTakes()).toEqual([
			[1.2, 30],
			[1.3, 30],
			[1.1, 40]
		]);
	});

	it('warns when the rest could not be placed again', async () => {
		const t = await setup();
		jest
			.spyOn(t.exchange, 'placeTakeProfit')
			.mockRejectedValue(new Error('rejected'));
		await t.service.closePart(1, 25, null, true);
		expect(await t.sync()).toBe(75);
		expect(t.sent.some(text => /15.*without a take/.test(text))).toBe(true);
	});
});
