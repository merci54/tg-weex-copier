import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaperExchange } from '../src/exchange/paper.exchange';
import { weexHeaders, weexPrehash } from '../src/exchange/weex.signer';

describe('weex signer', () => {
	it('builds prehash with query only when present', () => {
		expect(
			weexPrehash('1', 'get', '/capi/v3/order', 'symbol=BTCUSDT', '')
		).toBe('1GET/capi/v3/order?symbol=BTCUSDT');
		expect(weexPrehash('1', 'POST', '/capi/v3/order', '', '{"a":1}')).toBe(
			'1POST/capi/v3/order{"a":1}'
		);
	});

	it('signs with base64 HMAC-SHA256', () => {
		const headers = weexHeaders(
			{ apiKey: 'key', apiSecret: 'secret', passphrase: 'pass' },
			'POST',
			'/capi/v3/order',
			'',
			'{"a":1}',
			'1700000000000'
		);
		const expected = createHmac('sha256', 'secret')
			.update('1700000000000POST/capi/v3/order{"a":1}')
			.digest('base64');
		expect(headers['ACCESS-SIGN']).toBe(expected);
		expect(headers['ACCESS-PASSPHRASE']).toBe('pass');
	});
});

describe('PaperExchange', () => {
	let price = 100;
	let dir: string;
	let file: string;
	const prices = {
		symbolInfo: async () => null,
		lastPrice: async () => price
	};
	const create = (balance = 100) =>
		new PaperExchange(prices, balance, { stateFile: file });
	const entry = (side: 'LONG' | 'SHORT' = 'LONG', qty = '10') => ({
		symbol: 'XUSDT',
		side,
		qty,
		type: 'MARKET' as const,
		stopPrice: side === 'LONG' ? '95' : '105',
		clientOrderId: 'a'
	});

	beforeEach(() => {
		price = 100;
		dir = mkdtempSync(join(tmpdir(), 'paper-'));
		file = join(dir, 'state.json');
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it('fills market entry and hits take profit then stop', async () => {
		const exchange = create();
		await exchange.placeEntry(entry());
		await exchange.placeTakeProfit({
			symbol: 'XUSDT',
			side: 'LONG',
			triggerPrice: '105',
			qty: '4',
			clientOrderId: 'b'
		});
		price = 106;
		expect((await exchange.position('XUSDT', 'LONG'))?.size).toBe(6);
		price = 94;
		expect(await exchange.position('XUSDT', 'LONG')).toBeNull();
		const fees = (100 * 10 + 105 * 4 + 94 * 6) * 0.0008;
		expect((await exchange.balance()).available).toBeCloseTo(
			100 + 4 * 5 - 6 * 6 - fees,
			8
		);
	});

	it('reports fills with the id of the order that made them', async () => {
		const exchange = create();
		const id = await exchange.placeEntry(entry());
		const take = await exchange.placeTakeProfit({
			symbol: 'XUSDT',
			side: 'LONG',
			triggerPrice: '110',
			qty: '4',
			clientOrderId: 'tp1'
		});
		price = 110;
		await exchange.positions();
		const rest = await exchange.closePosition('XUSDT', 'LONG', '6');
		const fills = await exchange.fills('XUSDT', 0);
		expect(fills.map(fill => [fill.orderId, fill.side, fill.qty])).toEqual([
			[id, 'BUY', 10],
			[take, 'SELL', 4],
			[rest, 'SELL', 6]
		]);
		expect(fills[1]).toMatchObject({ price: 110, positionSide: 'LONG' });
		expect(fills[1]!.commission).toBeCloseTo(110 * 4 * 0.0008);
		expect(await exchange.fills('XUSDT', Date.now() + 1000)).toEqual([]);
	});

	it('finds orders by our own id', async () => {
		const exchange = create();
		const id = await exchange.placeEntry(entry());
		expect(await exchange.findOrder('XUSDT', 'a')).toBe(id);
		expect(await exchange.findOrder('XUSDT', 'b')).toBeNull();
		const close = await exchange.closePosition('XUSDT', 'LONG', '1', 'b');
		expect(await exchange.findOrder('XUSDT', 'b')).toBe(close);
		const take = await exchange.placeTakeProfit({
			symbol: 'XUSDT',
			side: 'LONG',
			triggerPrice: '110',
			qty: '4',
			clientOrderId: 'tp1'
		});
		const waiting = await exchange.waitingOrders();
		expect(waiting).toHaveLength(2);
		expect(waiting).toContainEqual({
			id: take,
			clientId: 'tp1',
			symbol: 'XUSDT',
			trigger: 110
		});
		expect(await exchange.positions()).toEqual([
			{ symbol: 'XUSDT', side: 'LONG', size: 9, entryPrice: 100 }
		]);
		price = 110;
		await exchange.positions();
		expect(await exchange.waitingOrders()).toHaveLength(1);
		expect(await exchange.findOrder('XUSDT', 'tp1')).toBe(take);
	});

	it('fills a short stop at the worse of trigger and price', async () => {
		const exchange = create();
		await exchange.placeEntry(entry('SHORT', '1'));
		price = 107;
		expect(await exchange.position('XUSDT', 'SHORT')).toBeNull();
		const fees = (100 + 107) * 0.0008;
		expect((await exchange.balance()).available).toBeCloseTo(100 - 7 - fees, 8);
	});

	it('fills limit short only when price reaches it', async () => {
		const exchange = create();
		const id = await exchange.placeEntry({
			symbol: 'XUSDT',
			side: 'SHORT',
			qty: '1',
			type: 'LIMIT',
			price: '102',
			stopPrice: '110',
			clientOrderId: 'c'
		});
		expect((await exchange.order('XUSDT', id)).status).toBe('NEW');
		price = 102.5;
		expect((await exchange.order('XUSDT', id)).status).toBe('FILLED');
		expect(await exchange.findStopLoss('XUSDT', 'SHORT')).not.toBeNull();
	});

	it('charges the taker fee from symbol info on every fill', async () => {
		const exchange = new PaperExchange(
			{
				symbolInfo: async () => ({
					symbol: 'XUSDT',
					pricePrecision: 2,
					quantityPrecision: 2,
					minQty: 0.01,
					maxLeverage: 20,
					takerFee: 0.001
				}),
				lastPrice: async () => price
			},
			100,
			{ stateFile: file }
		);
		await exchange.placeEntry(entry('LONG', '1'));
		await exchange.closePosition('XUSDT', 'LONG', '1');
		expect((await exchange.balance()).available).toBeCloseTo(100 - 0.2, 8);
	});

	it('excludes margin of open positions from available balance', async () => {
		const exchange = create();
		await exchange.setLeverage('XUSDT', 5);
		await exchange.placeEntry(entry('LONG', '2'));
		expect((await exchange.balance()).available).toBeCloseTo(
			100 - 200 * 0.0008 - 200 / 5,
			8
		);
	});

	it('keeps state in the file across instances', async () => {
		const first = create();
		await first.setLeverage('XUSDT', 4);
		const id = await first.placeEntry(entry('LONG', '2'));
		await first.placeTakeProfit({
			symbol: 'XUSDT',
			side: 'LONG',
			triggerPrice: '110',
			qty: '1',
			clientOrderId: 'tp'
		});
		const stop = await first.findStopLoss('XUSDT', 'LONG');
		expect(existsSync(file)).toBe(true);

		const second = create(999);
		expect((await second.balance()).available).toBeCloseTo(
			(await first.balance()).available,
			8
		);
		expect(await second.findStopLoss('XUSDT', 'LONG')).toEqual(stop);
		expect(await second.order('XUSDT', id)).toEqual({
			status: 'FILLED',
			executedQty: 2,
			avgPrice: 100,
			clientId: 'a'
		});
		price = 111;
		expect((await second.position('XUSDT', 'LONG'))?.size).toBe(1);
		const third = create();
		expect((await third.position('XUSDT', 'LONG'))?.size).toBe(1);
		const next = await third.placeStopLoss({
			symbol: 'XUSDT',
			side: 'LONG',
			triggerPrice: '90',
			clientOrderId: 's'
		});
		expect(next).not.toBe(stop);
	});

	it('reserves margin for open limit entries', async () => {
		const exchange = create();
		await exchange.setLeverage('XUSDT', 4);
		const id = await exchange.placeEntry({
			symbol: 'XUSDT',
			side: 'LONG',
			qty: '2',
			type: 'LIMIT',
			price: '90',
			stopPrice: '85',
			clientOrderId: 'l'
		});
		expect((await exchange.balance()).available).toBeCloseTo(100 - 180 / 4, 8);
		await exchange.cancelOrder('XUSDT', id);
		expect((await exchange.balance()).available).toBeCloseTo(100, 8);
	});

	it('rejects cancelling an order that is not open', async () => {
		const exchange = create();
		const id = await exchange.placeEntry(entry('LONG', '1'));
		await expect(exchange.cancelOrder('XUSDT', id)).rejects.toThrow(/FILLED/);
		await expect(exchange.cancelOrder('XUSDT', 'nope')).rejects.toThrow(
			/unknown/
		);
	});

	it('rejects moving or cancelling unknown and inactive stops', async () => {
		const exchange = create();
		await exchange.placeEntry(entry('LONG', '1'));
		const { id: stop } = (await exchange.findStopLoss('XUSDT', 'LONG'))!;
		await exchange.moveStop(stop, '96');
		await expect(exchange.moveStop('nope', '96')).rejects.toThrow(/unknown/);
		await expect(exchange.cancelAlgo('nope')).rejects.toThrow(/unknown/);
		await exchange.cancelAlgo(stop);
		await expect(exchange.cancelAlgo(stop)).rejects.toThrow(/not active/);
		await expect(exchange.moveStop(stop, '97')).rejects.toThrow(/not active/);
	});

	it('rejects closing more than the position or a missing one', async () => {
		const exchange = create();
		await expect(exchange.closePosition('XUSDT', 'LONG', '1')).rejects.toThrow(
			/no LONG position/
		);
		await exchange.placeEntry(entry('LONG', '2'));
		await expect(exchange.closePosition('XUSDT', 'LONG', '3')).rejects.toThrow(
			/exceeds/
		);
		await expect(exchange.closePosition('XUSDT', 'SHORT', '1')).rejects.toThrow(
			/no SHORT position/
		);
		await exchange.closePosition('XUSDT', 'LONG', '2');
		expect(await exchange.position('XUSDT', 'LONG')).toBeNull();
	});

	it('asks the price source why a symbol is not tradable', async () => {
		expect(await create().whyNotTradable('XUSDT')).toBeNull();
		const exchange = new PaperExchange(
			{
				...prices,
				whyNotTradable: async () => 'listed on WEEX but not tradable via API'
			},
			100,
			{ stateFile: file }
		);
		expect(await exchange.whyNotTradable('XUSDT')).toBe(
			'listed on WEEX but not tradable via API'
		);
	});

	it('starts fresh when the state file is corrupt', async () => {
		writeFileSync(file, '{oops');
		const exchange = create(50);
		expect(await exchange.balance()).toEqual({ total: 50, available: 50 });
		expect(await exchange.position('XUSDT', 'LONG')).toBeNull();
	});
});
