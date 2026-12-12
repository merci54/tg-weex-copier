import { createHmac } from 'node:crypto';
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
	const prices = {
		symbolInfo: async () => null,
		lastPrice: async () => price
	};

	beforeEach(() => {
		price = 100;
	});

	it('fills market entry and hits take profit then stop', async () => {
		const exchange = new PaperExchange(prices, 100);
		await exchange.placeEntry({
			symbol: 'XUSDT',
			side: 'LONG',
			qty: '10',
			type: 'MARKET',
			stopPrice: '95',
			clientOrderId: 'a'
		});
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
		expect(await exchange.availableUsdt()).toBe(100 + 4 * 5 - 6 * 5);
	});

	it('fills limit short only when price reaches it', async () => {
		const exchange = new PaperExchange(prices, 100);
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
});
