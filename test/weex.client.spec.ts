import { AppConfig } from '../src/config/app.config';
import {
	quoteBigInts,
	WeexClient,
	WeexError
} from '../src/exchange/weex.client';

describe('quoteBigInts', () => {
	it('keeps 18-19 digit ids exact', () => {
		const text =
			'{"algoId":812345678901234567,"list":[{"orderId": 7023456789012345671 }],"qty":12,"price":69350.123456789012345}';
		const data = JSON.parse(quoteBigInts(text));
		expect(data.algoId).toBe('812345678901234567');
		expect(data.list[0].orderId).toBe('7023456789012345671');
		expect(data.qty).toBe(12);
		expect(data.price).toBeCloseTo(69350.123456789);
	});

	it('leaves short numbers and strings alone', () => {
		const text = '{"time":1764505776890,"id":"1234567890123456789","n":-5}';
		expect(quoteBigInts(text)).toBe(text);
	});
});

describe('WeexClient', () => {
	const config = {
		weex: {
			baseUrl: 'https://example.test',
			apiKey: 'k',
			apiSecret: 's',
			passphrase: 'p'
		}
	} as unknown as AppConfig;
	let responses: string[];
	let urls: string[];
	const realFetch = global.fetch;

	beforeEach(() => {
		responses = [];
		urls = [];
		global.fetch = jest.fn(async (url: string | URL | Request) => {
			urls.push(String(url));
			return new Response(responses.shift() ?? 'null', { status: 200 });
		}) as typeof fetch;
	});

	afterEach(() => {
		global.fetch = realFetch;
	});

	it('finds our stop loss by type and client id', async () => {
		responses.push(
			'[{"algoId":1,"orderType":"TAKE_PROFIT_MARKET","positionSide":"LONG"},' +
				'{"algoId":2,"orderType":"STOP_MARKET","positionSide":"SHORT"},' +
				'{"algoId":3,"orderType":"STOP_MARKET","positionSide":"LONG"},' +
				'{"algoId":812345678901234567,"orderType":"STOP_MARKET",' +
				'"positionSide":"LONG","clientAlgoId":"cp7-s"}]'
		);
		const client = new WeexClient(config);
		expect(await client.findStopLoss('XUSDT', 'LONG')).toBe(
			'812345678901234567'
		);
	});

	it('falls back to any stop of the side', async () => {
		responses.push(
			JSON.stringify([
				{ algoId: 1, orderType: 'TAKE_PROFIT', positionSide: 'LONG' },
				{ algoId: 4, orderType: 'STOP', positionSide: 'LONG' }
			])
		);
		const client = new WeexClient(config);
		expect(await client.findStopLoss('XUSDT', 'LONG')).toBe('4');
	});

	it('throws when a cancel is rejected in a 200 body', async () => {
		responses.push(
			JSON.stringify({
				orderId: '1',
				success: false,
				errorCode: '-2011',
				errorMessage: 'unknown order'
			})
		);
		const client = new WeexClient(config);
		await expect(client.cancelAlgo('1')).rejects.toThrow(WeexError);
	});

	it('tries every protect order and reports all failures', async () => {
		responses.push(
			'[{"algoId":812345678901234567,"positionSide":"LONG"},{"algoId":2,"positionSide":"LONG"},{"algoId":3,"positionSide":"SHORT"}]',
			JSON.stringify({ success: false, errorMessage: 'busy' }),
			JSON.stringify({ success: true })
		);
		const client = new WeexClient(config);
		await expect(client.cancelProtectOrders('XUSDT', 'LONG')).rejects.toThrow(
			/812345678901234567.*busy/
		);
		expect(urls).toHaveLength(3);
		expect(urls[2]).toContain('orderId=2');
	});

	it('reads last price from trades and caches it for a second', async () => {
		responses.push('[{"price":"47927.9"}]');
		const client = new WeexClient(config);
		const [a, b] = await Promise.all([
			client.lastPrice('BTCUSDT'),
			client.lastPrice('BTCUSDT')
		]);
		expect(a).toBe(47927.9);
		expect(b).toBe(47927.9);
		expect(urls).toHaveLength(1);
		expect(urls[0]).toContain('/capi/v3/market/trades?symbol=BTCUSDT&limit=1');
	});

	it('keeps cached symbols when the refresh fails', async () => {
		responses.push(
			JSON.stringify({
				symbols: [
					{
						symbol: 'XUSDT',
						pricePrecision: 2,
						quantityPrecision: 1,
						minOrderSize: 0.1,
						contractVal: 0.1,
						maxLeverage: 50
					}
				]
			})
		);
		const client = new WeexClient(config);
		const now = Date.now();
		const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
		expect((await client.symbolInfo('XUSDT'))?.maxLeverage).toBe(50);
		spy.mockReturnValue(now + 3700_000);
		(global.fetch as jest.Mock).mockRejectedValueOnce(new Error('down'));
		expect((await client.symbolInfo('XUSDT'))?.maxLeverage).toBe(50);
		spy.mockRestore();
	});

	it('sends the stop order id as an exact string', async () => {
		const bodies: string[] = [];
		global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
			bodies.push(String(init?.body));
			return new Response('{"success":true}', { status: 200 });
		}) as typeof fetch;
		const client = new WeexClient(config);
		await client.moveStop('812345678901234567', '100');
		expect(JSON.parse(bodies[0]).orderId).toBe('812345678901234567');
	});
});
