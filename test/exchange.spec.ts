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
		expect(await exchange.availableUsdt()).toBeCloseTo(
			100 + 4 * 5 - 6 * 6 - fees,
			8
		);
	});

	it('fills a short stop at the worse of trigger and price', async () => {
		const exchange = create();
		await exchange.placeEntry(entry('SHORT', '1'));
		price = 107;
		expect(await exchange.position('XUSDT', 'SHORT')).toBeNull();
		const fees = (100 + 107) * 0.0008;
		expect(await exchange.availableUsdt()).toBeCloseTo(100 - 7 - fees, 8);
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
		expect(await exchange.availableUsdt()).toBeCloseTo(100 - 0.2, 8);
	});

	it('excludes margin of open positions from available balance', async () => {
		const exchange = create();
		await exchange.setLeverage('XUSDT', 5);
		await exchange.placeEntry(entry('LONG', '2'));
		expect(await exchange.availableUsdt()).toBeCloseTo(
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
		expect(await second.availableUsdt()).toBeCloseTo(
			await first.availableUsdt(),
			8
		);
		expect(await second.findStopLoss('XUSDT', 'LONG')).toBe(stop);
		expect(await second.order('XUSDT', id)).toEqual({
			status: 'FILLED',
			executedQty: 2,
			avgPrice: 100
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

	it('starts fresh when the state file is corrupt', async () => {
		writeFileSync(file, '{oops');
		const exchange = create(50);
		expect(await exchange.availableUsdt()).toBe(50);
		expect(await exchange.position('XUSDT', 'LONG')).toBeNull();
	});
});
