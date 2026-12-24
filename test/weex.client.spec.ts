import { createHmac } from 'node:crypto';
import { AppConfig } from '../src/config/app.config';
import {
	isRefused,
	quoteBigInts,
	WeexClient,
	WeexError
} from '../src/exchange/weex.client';
import { skipWaits } from './harness';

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

	it('does not touch digits inside strings', () => {
		const text =
			'{"msg":"bad id: 1234567890123456}","e":"a\\"b:12345678901234567,","id":1234567890123456}';
		const quoted = quoteBigInts(text);
		const data = JSON.parse(quoted);
		expect(data.msg).toBe('bad id: 1234567890123456}');
		expect(data.e).toBe('a"b:12345678901234567,');
		expect(data.id).toBe('1234567890123456');
		expect(quoted.slice(0, 50)).toBe(text.slice(0, 50));
	});

	it('quotes big ints in arrays', () => {
		const data = JSON.parse(
			quoteBigInts('[812345678901234567, -7023456789012345671,5]')
		);
		expect(data).toEqual(['812345678901234567', '-7023456789012345671', 5]);
	});

	it('keeps prices, exponents and ms timestamps as numbers', () => {
		const text =
			'{"price":"69350.1","p":0.12345678901234567,"e":1.5e10,"t":[1764505776890,-0.5]}';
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
				'{"algoId":3,"orderType":"STOP_MARKET","positionSide":"LONG",' +
				'"clientAlgoId":"cp7-sl-lq3k9x"},' +
				'{"algoId":812345678901234567,"orderType":"STOP_MARKET",' +
				'"positionSide":"LONG","clientAlgoId":"cp7-s-lq3k9x"}]'
		);
		const client = new WeexClient(config);
		expect((await client.findStopLoss('XUSDT', 'LONG'))?.id).toBe(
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
		expect((await client.findStopLoss('XUSDT', 'LONG'))?.id).toBe('4');
	});

	it('does not take an order that opens a position for a stop', async () => {
		const stop = { algoId: 4, orderType: 'STOP_MARKET', positionSide: 'LONG' };
		responses.push(JSON.stringify([{ ...stop, side: 'BUY' }]));
		const client = new WeexClient(config);
		expect(await client.findStopLoss('XUSDT', 'LONG')).toBeNull();
		responses.push(JSON.stringify([{ ...stop, side: 'SELL' }]));
		expect((await client.findStopLoss('XUSDT', 'LONG'))?.id).toBe('4');
	});

	it('throws when a cancel is rejected in a 200 body', async () => {
		const refused = {
			orderId: '1',
			success: false,
			errorCode: '-2011',
			errorMessage: 'unknown order'
		};
		responses.push(JSON.stringify(refused), JSON.stringify([refused]));
		const client = new WeexClient(config);
		await expect(client.cancelAlgo('1')).rejects.toThrow(WeexError);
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

	it('removes the stops and takes of one side', async () => {
		responses.push(
			'[{"algoId":2,"positionSide":"LONG"},{"algoId":3,"positionSide":"SHORT"}]',
			''
		);
		const client = new WeexClient(config);
		await client.cancelProtectOrders('XUSDT', 'LONG');
		expect(urls).toHaveLength(2);
		expect(urls[1]).toContain('orderId=2');
	});

	it('leaves out what a request does not need', async () => {
		responses.push(
			'[]',
			'[{"asset":"USDT","balance":"1","availableBalance":"1"}]'
		);
		const client = new WeexClient(config);
		await client.waitingOrders();
		await client.balance();
		expect(urls[0]).toMatch(/\/openAlgoOrders\?limit=\d+$/);
		expect(urls[1]).toBe('https://example.test/capi/v3/account/balance');
	});

	it('signs private requests with the keys and no public ones', async () => {
		responses.push('[]', '[{"price":"1"}]');
		const client = new WeexClient(config);
		await client.findStopLoss('XUSDT', 'LONG');
		await client.lastPrice('XUSDT');
		const [asked, open] = (global.fetch as jest.Mock).mock.calls.map(
			([, init]) => init.headers
		);
		const time = asked['ACCESS-TIMESTAMP'];
		expect(Math.abs(Date.now() - Number(time))).toBeLessThan(5000);
		const { search, pathname } = new URL(urls[0]!);
		expect(asked).toMatchObject({
			'ACCESS-KEY': 'k',
			'ACCESS-PASSPHRASE': 'p',
			'ACCESS-SIGN': createHmac('sha256', 's')
				.update(`${time}GET${pathname}${search}`)
				.digest('base64')
		});
		expect(JSON.stringify(open)).not.toContain('ACCESS');
	});

	it('signs the body of an order', async () => {
		responses.push('{"orderId":"5"}');
		await new WeexClient(config).closePosition('XUSDT', 'LONG', '1', 'c1');
		const [url, { headers, body }] = (global.fetch as jest.Mock).mock.calls[0];
		expect(headers['ACCESS-SIGN']).toBe(
			createHmac('sha256', 's')
				.update(
					`${headers['ACCESS-TIMESTAMP']}POST${new URL(url).pathname}${body}`
				)
				.digest('base64')
		);
	});

	it('asks nothing private without keys', async () => {
		const client = new WeexClient({
			weex: { ...config.weex, apiSecret: '' }
		} as AppConfig);
		await expect(client.balance()).rejects.toThrow(/keys are not set/);
		expect(urls).toEqual([]);
	});

	it('has no price when WEEX shows no trades, and asks again', async () => {
		responses.push('[]', '[{"price":"1.5"}]');
		const client = new WeexClient(config);
		await expect(client.lastPrice('XUSDT')).rejects.toThrow(/no price/);
		expect(await client.lastPrice('XUSDT')).toBe(1.5);
	});

	it('fails when WEEX refuses to move a stop', async () => {
		responses.push('{"success":false,"errorCode":-3300,"errorMessage":"gone"}');
		await expect(new WeexClient(config).moveStop('1', '2')).rejects.toThrow(
			/gone/
		);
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

	const symbolsBody = JSON.stringify({
		symbols: [
			{
				symbol: 'XUSDT',
				pricePrecision: 2,
				quantityPrecision: 1,
				minOrderSize: 0.1,
				contractVal: 0.1,
				maxLeverage: 50,
				maxOrderSize: 14000,
				maxPositionSize: 20000,
				marketOpenLimitSize: 7000
			},
			{
				symbol: 'YUSDT',
				pricePrecision: 2,
				quantityPrecision: 1,
				minOrderSize: 0.1,
				contractVal: 0.1,
				maxLeverage: 20,
				maxOrderSize: 0
			}
		]
	});

	const routeSymbols = () => {
		global.fetch = jest.fn(async (url: string | URL | Request) => {
			urls.push(String(url));
			const body = String(url).includes('apiTradingSymbols')
				? '["XUSDT","ZUSDT"]'
				: symbolsBody;
			return new Response(body, { status: 200 });
		}) as typeof fetch;
	};

	it('only returns symbols that are tradable via API', async () => {
		routeSymbols();
		const client = new WeexClient(config);
		expect((await client.symbolInfo('XUSDT'))?.maxLeverage).toBe(50);
		expect(await client.symbolInfo('YUSDT')).toBeNull();
		expect(await client.symbolInfo('ZUSDT')).toBeNull();
		expect(await client.whyNotTradable('XUSDT')).toBeNull();
		expect(await client.whyNotTradable('YUSDT')).toBe(
			'listed on WEEX but not tradable via API'
		);
		expect(await client.whyNotTradable('QUSDT')).toBe('not listed on WEEX');
		expect(await client.manualInfo('XUSDT')).toBeNull();
		expect((await client.manualInfo('YUSDT'))?.maxLeverage).toBe(20);
		expect(urls).toHaveLength(2);
	});

	it('knows the biggest order WEEX takes, zero means no limit', async () => {
		routeSymbols();
		const client = new WeexClient(config);
		expect((await client.symbolInfo('XUSDT'))?.maxQty).toBe(7000);
		expect((await client.manualInfo('YUSDT'))?.maxQty).toBeUndefined();
	});

	it('does not start with an empty list of coins', async () => {
		global.fetch = jest.fn(async () => new Response('[]')) as typeof fetch;
		const client = new WeexClient(config);
		await expect(client.symbolInfo('XUSDT')).rejects.toThrow(/empty/);
	});

	it('keeps cached symbols when WEEX answers with an empty list', async () => {
		routeSymbols();
		const client = new WeexClient(config);
		const now = Date.now();
		const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
		await client.symbolInfo('XUSDT');
		spy.mockReturnValue(now + 3700_000);
		(global.fetch as jest.Mock).mockImplementation(
			async url =>
				new Response(
					String(url).includes('apiTradingSymbols') ? '[]' : symbolsBody
				)
		);
		expect((await client.symbolInfo('XUSDT'))?.maxLeverage).toBe(50);
		spy.mockRestore();
	});

	it('reads the whole balance and what is free', async () => {
		responses.push(
			'[{"asset":"BTC","balance":"1"},{"asset":"USDT","balance":"303.66","availableBalance":"284.55"}]'
		);
		expect(await new WeexClient(config).balance()).toEqual({
			total: 303.66,
			available: 284.55
		});
	});

	it.each(['[]', '[{"asset":"USDT","balance":"303.66"}]'])(
		'does not take the balance %s for an empty account',
		async answer => {
			responses.push(answer);
			await expect(new WeexClient(config).balance()).rejects.toThrow(/USDT/);
		}
	);

	it('keeps cached symbols when the refresh fails', async () => {
		routeSymbols();
		const client = new WeexClient(config);
		const now = Date.now();
		const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
		expect((await client.symbolInfo('XUSDT'))?.maxLeverage).toBe(50);
		spy.mockReturnValue(now + 3700_000);
		(global.fetch as jest.Mock).mockRejectedValueOnce(new Error('down'));
		expect((await client.symbolInfo('XUSDT'))?.maxLeverage).toBe(50);
		expect(await client.symbolInfo('YUSDT')).toBeNull();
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

	it('does not take an odd position answer for "no position"', async () => {
		const client = new WeexClient(config);
		responses.push('{"code":"-1054","message":"retry later"}');
		await expect(client.position('XUSDT', 'LONG')).rejects.toThrow(WeexError);
		responses.push('{"data":[]}');
		await expect(client.position('XUSDT', 'LONG')).rejects.toThrow(WeexError);
		responses.push('[]');
		expect(await client.position('XUSDT', 'LONG')).toBeNull();
	});

	it.each(['null', '{}', '[]'])(
		'reads the answer %s as "no positions and no orders"',
		async answer => {
			responses.push(answer, answer, answer);
			const client = new WeexClient(config);
			expect(await client.positions()).toEqual([]);
			expect(await client.waitingOrders()).toEqual([]);
			expect(await client.fills('XUSDT', Date.now() - 1000)).toEqual([]);
		}
	);

	it('refuses an accepted order without an id', async () => {
		const client = new WeexClient(config);
		responses.push('{"success":true,"errorCode":"","errorMessage":""}');
		await expect(
			client.closePosition('XUSDT', 'LONG', '1', 'cp1-c-a')
		).rejects.toThrow(WeexError);
	});

	it('prefers our own stop to a stop the user placed', async () => {
		responses.push(
			JSON.stringify([
				{
					algoId: 5,
					orderType: 'STOP_MARKET',
					positionSide: 'LONG',
					clientAlgoId: 'web-1'
				},
				{
					algoId: 6,
					symbol: 'XUSDT',
					orderType: 'STOP_MARKET',
					positionSide: 'LONG',
					triggerPrice: '1.0376',
					clientAlgoId: 'cp3-e-mxyrz3yqsl'
				}
			])
		);
		const client = new WeexClient(config);
		expect(await client.findStopLoss('XUSDT', 'LONG')).toEqual({
			id: '6',
			clientId: 'cp3-e-mxyrz3yqsl',
			symbol: 'XUSDT',
			trigger: 1.0376
		});
	});

	describe('what it sends', () => {
		type Sent = [method: string, path: string, body: unknown];
		let sent: Sent[];
		beforeEach(() => {
			sent = [];
			global.fetch = jest.fn(
				async (url: string | URL | Request, init?: RequestInit) => {
					const { pathname } = new URL(String(url));
					const body = init?.body ? JSON.parse(String(init.body)) : null;
					sent.push([String(init?.method), pathname, body]);
					const answer = pathname.endsWith('/leverage')
						? { marginType: 'ISOLATED' }
						: { orderId: '1', success: true };
					return new Response(JSON.stringify(answer));
				}
			) as typeof fetch;
		});

		const entry = {
			symbol: 'XUSDT',
			qty: '10',
			stopPrice: '0.9',
			clientOrderId: 'cp1-e-a'
		};

		it('a market entry with its stop', async () => {
			const client = new WeexClient(config);
			await client.placeEntry({ ...entry, side: 'LONG', type: 'MARKET' });
			expect(sent).toEqual([
				[
					'POST',
					'/capi/v3/order',
					{
						symbol: 'XUSDT',
						side: 'BUY',
						positionSide: 'LONG',
						type: 'MARKET',
						quantity: '10',
						newClientOrderId: 'cp1-e-a',
						slTriggerPrice: '0.9',
						SlWorkingType: 'MARK_PRICE'
					}
				]
			]);
		});

		it('a limit entry with its price', async () => {
			const client = new WeexClient(config);
			await client.placeEntry({
				...entry,
				side: 'SHORT',
				type: 'LIMIT',
				price: '0.8'
			});
			expect(sent[0]![2]).toMatchObject({
				side: 'SELL',
				positionSide: 'SHORT',
				type: 'LIMIT',
				price: '0.8',
				timeInForce: 'GTC'
			});
		});

		it.each([
			['LONG' as const, 'SELL'],
			['SHORT' as const, 'BUY']
		])('a close of %s that can not open anything', async (side, order) => {
			const client = new WeexClient(config);
			await client.closePosition('XUSDT', side, '4', 'cp1-c-a');
			expect(sent).toEqual([
				[
					'POST',
					'/capi/v3/order',
					{
						symbol: 'XUSDT',
						side: order,
						positionSide: side,
						type: 'MARKET',
						quantity: '4',
						reduceOnly: true,
						newClientOrderId: 'cp1-c-a'
					}
				]
			]);
		});

		it('a take for its part and a stop for the whole position', async () => {
			const client = new WeexClient(config);
			const order = { symbol: 'XUSDT', side: 'LONG' as const };
			await client.placeTakeProfit({
				...order,
				triggerPrice: '1.1',
				qty: '4',
				clientOrderId: 'cp1-t1-a'
			});
			await client.placeStopLoss({
				...order,
				triggerPrice: '0.9',
				clientOrderId: 'cp1-s-a'
			});
			const path = '/capi/v3/placeTpSlOrder';
			const common = { symbol: 'XUSDT', positionSide: 'LONG' };
			expect(sent).toEqual([
				[
					'POST',
					path,
					{
						...common,
						planType: 'TAKE_PROFIT',
						triggerPrice: '1.1',
						triggerPriceType: 'CONTRACT_PRICE',
						quantity: '4',
						clientAlgoId: 'cp1-t1-a'
					}
				],
				[
					'POST',
					path,
					{
						...common,
						planType: 'STOP_LOSS',
						triggerPrice: '0.9',
						triggerPriceType: 'MARK_PRICE',
						clientAlgoId: 'cp1-s-a'
					}
				]
			]);
		});

		it('isolated margin and the same leverage for both sides', async () => {
			const client = new WeexClient(config);
			await client.setLeverage('XUSDT', 7);
			expect(sent.map(([, path, body]) => [path, body])).toEqual([
				[
					'/capi/v3/account/marginType',
					{
						symbol: 'XUSDT',
						marginType: 'ISOLATED',
						separatedType: 'COMBINED'
					}
				],
				[
					'/capi/v3/account/leverage',
					{
						symbol: 'XUSDT',
						marginType: 'ISOLATED',
						isolatedLongLeverage: '7',
						isolatedShortLeverage: '7'
					}
				]
			]);
		});
	});

	it('does not enter with cross margin', async () => {
		responses.push(
			'{"code":-1,"msg":"has a position"}',
			'{}',
			'[{"symbol":"XUSDT","marginType":"CROSSED"}]'
		);
		const client = new WeexClient(config);
		await expect(client.setLeverage('XUSDT', 7)).rejects.toThrow(/CROSSED/);
	});

	it.each([
		['is isolated already', '[{"symbol":"XUSDT","marginType":"ISOLATED"}]'],
		['is not known', '{}']
	])(
		'enters when WEEX does not switch the margin that %s',
		async (_, answer) => {
			responses.push('{"code":-1,"msg":"has a position"}', '{}', answer);
			await new WeexClient(config).setLeverage('XUSDT', 7);
			expect(urls).toHaveLength(3);
		}
	);

	it('counts a side that WEEX splits into several positions as one', async () => {
		const row = (size: string, openValue: string) => ({
			symbol: 'XUSDT',
			side: 'LONG',
			size,
			openValue
		});
		responses.push(JSON.stringify([row('50', '60'), row('150', '150')]));
		const client = new WeexClient(config);
		expect(await client.positions()).toEqual([
			{ symbol: 'XUSDT', side: 'LONG', size: 200, entryPrice: 1.05 }
		]);
	});

	it('finds the position by its coin and side', async () => {
		const row = (symbol: string, side: string, size: string) => ({
			symbol,
			side,
			size,
			openValue: '20'
		});
		responses.push(
			JSON.stringify([
				row('YUSDT', 'LONG', '1'),
				row('XUSDT', 'SHORT', '2'),
				row('XUSDT', 'LONG', '10')
			])
		);
		const client = new WeexClient(config);
		expect(await client.position('XUSDT', 'LONG')).toMatchObject({
			size: 10,
			entryPrice: 2
		});
	});

	it('reads how much of an order has filled', async () => {
		responses.push(
			'{"status":"new","executedQty":"4","avgPrice":"1.5","clientOrderId":"cp1-e"}'
		);
		const client = new WeexClient(config);
		expect(await client.order('XUSDT', '1')).toEqual({
			status: 'NEW',
			executedQty: 4,
			avgPrice: 1.5,
			clientId: 'cp1-e'
		});
	});

	describe('retries', () => {
		beforeEach(() => void skipWaits());
		afterEach(() => jest.restoreAllMocks());

		it('repeats a failed read', async () => {
			(global.fetch as jest.Mock).mockRejectedValueOnce(
				new TypeError('fetch failed')
			);
			responses.push('[{"price":"5"}]');
			const client = new WeexClient(config);
			expect(await client.lastPrice('XUSDT')).toBe(5);
		});

		it('gives the first try less time, but never the only one', async () => {
			const limits = jest.spyOn(AbortSignal, 'timeout');
			const times = () => limits.mock.calls.map(([ms]) => ms);
			(global.fetch as jest.Mock).mockRejectedValueOnce(
				new TypeError('fetch failed')
			);
			responses.push('[{"price":"5"}]');
			const client = new WeexClient(config);
			await client.lastPrice('XUSDT');
			expect(times()).toEqual([5000, 10000]);
			limits.mockClear();
			responses.push('{"success":true}');
			await client.cancelAlgo('1');
			expect(times()).toEqual([10000]);
		});

		it('does not repeat a read that WEEX refused', async () => {
			responses.push('{"code":-1121,"msg":"Invalid symbol."}');
			const client = new WeexClient(config);
			await expect(client.lastPrice('XUSDT')).rejects.toThrow('Invalid symbol');
			expect(urls).toHaveLength(1);
		});
	});

	describe('looking for an order by our own id', () => {
		const serve = (answers: Record<string, string>) => {
			global.fetch = jest.fn(async (url: string | URL | Request) => {
				const { pathname, search } = new URL(String(url));
				urls.push(`${pathname}${search}`);
				return new Response(answers[pathname] ?? '[]');
			}) as typeof fetch;
			return new WeexClient(config);
		};

		it('finds a take that has already fired', async () => {
			const client = serve({
				'/capi/v3/allAlgoOrders':
					'{"orders":[{"algoId":830255200005521490,"clientAlgoId":"cp1-t1-a","algoStatus":"FILLED"}],"hasMore":false}'
			});
			expect(await client.findOrder('XUSDT', 'cp1-t1-a')).toBe(
				'830255200005521490'
			);
			expect(urls.at(-1)).toBe('/capi/v3/allAlgoOrders?symbol=XUSDT&limit=100');
			expect(await client.findOrder('XUSDT', 'cp1-t2-a')).toBeNull();
		});

		it('does not need the history of stops and takes', async () => {
			const client = serve({
				'/capi/v3/allAlgoOrders': '{"code":-1000,"msg":"unknown error"}'
			});
			expect(await client.findOrder('XUSDT', 'cp1-t1-a')).toBeNull();
		});

		it('does not hide that the history of orders failed', async () => {
			const client = serve({
				'/capi/v3/order/history': '{"code":-1000,"msg":"unknown error"}'
			});
			await expect(client.findOrder('XUSDT', 'cp1-c-a')).rejects.toThrow(
				'unknown error'
			);
		});
	});

	describe('an order call', () => {
		let posts: string[];
		let reads: string[];
		beforeEach(() => {
			skipWaits();
			posts = [];
			reads = [];
		});
		afterEach(() => jest.restoreAllMocks());

		const serve = (order: () => Response, found: Record<string, unknown[]>) => {
			global.fetch = jest.fn(
				async (url: string | URL | Request, init?: RequestInit) => {
					const path = new URL(String(url)).pathname;
					(init?.method === 'POST' ? posts : reads).push(path);
					if (init?.method === 'POST') return order();
					return new Response(JSON.stringify(found[path] ?? []));
				}
			) as typeof fetch;
		};
		const noAnswer = () => {
			throw new TypeError('fetch failed');
		};

		it('takes the order that WEEX accepted without an answer', async () => {
			serve(noAnswer, {
				'/capi/v3/order/history': [
					{ orderId: '76', clientOrderId: 'cp1-c-0' },
					{ orderId: '77', clientOrderId: 'cp1-c-a' }
				]
			});
			const client = new WeexClient(config);
			expect(await client.closePosition('XUSDT', 'LONG', '1', 'cp1-c-a')).toBe(
				'77'
			);
			expect(posts).toHaveLength(1);
		});

		it.each([
			['an empty answer', '', 200],
			['null', 'null', 200],
			['an empty list', '[]', 200],
			['a server error with its own code', '{"code":-1001,"msg":"x"}', 500]
		])('looks for the order after %s', async (_, body, status) => {
			serve(() => new Response(body, { status }), {
				'/capi/v3/order/history': [{ orderId: '77', clientOrderId: 'cp1-c-a' }]
			});
			const client = new WeexClient(config);
			expect(await client.closePosition('XUSDT', 'LONG', '1', 'cp1-c-a')).toBe(
				'77'
			);
			expect(posts).toHaveLength(1);
		});

		it('takes the take that WEEX accepted without an id', async () => {
			serve(() => new Response('[{"success":true}]'), {
				'/capi/v3/openAlgoOrders': [
					{ algoId: '88', clientAlgoId: 'cp1-t1-a', triggerPrice: '1.1' }
				]
			});
			const client = new WeexClient(config);
			const take = {
				symbol: 'XUSDT',
				side: 'LONG' as const,
				triggerPrice: '1.1',
				qty: '1',
				clientOrderId: 'cp1-t1-a'
			};
			expect(await client.placeTakeProfit(take)).toBe('88');
		});

		it('fails without a second order when WEEX does not have it', async () => {
			serve(noAnswer, {});
			const client = new WeexClient(config);
			const error = await client
				.closePosition('XUSDT', 'LONG', '1', 'cp1-c-a')
				.catch((error: unknown) => error);
			expect(String(error)).toContain('fetch failed');
			expect(isRefused(error)).toBe(false);
			expect(posts).toHaveLength(1);
		});

		it.each([
			'{"code":-3007,"msg":"max order quantity"}',
			'{"success":false,"errorCode":-3007,"errorMessage":"max order quantity"}',
			'[{"success":false,"errorCode":-3007,"errorMessage":"max order quantity"}]'
		])('does not look for an order that WEEX refused with %s', async answer => {
			serve(() => new Response(answer), {});
			const client = new WeexClient(config);
			const error = await client
				.closePosition('XUSDT', 'LONG', '1', 'cp1-c-a')
				.catch((error: unknown) => error);
			expect(isRefused(error)).toBe(true);
			expect(String(error)).toContain('max order quantity');
			expect(reads).toHaveLength(0);
		});
	});

	describe('fills', () => {
		const DAY = 24 * 3600_000;
		const trade = (id: number, time: number) => ({
			id,
			orderId: 1,
			side: 'BUY',
			positionSide: 'LONG',
			price: '1',
			qty: '1',
			commission: '0',
			time
		});
		const serve = (all: ReturnType<typeof trade>[]) => {
			global.fetch = jest.fn(async (url: string | URL | Request) => {
				urls.push(String(url));
				const query = new URL(String(url)).searchParams;
				const from = Number(query.get('startTime'));
				const to = Number(query.get('endTime'));
				if (to - from > 7 * DAY)
					return new Response(
						'{"code":-1170,"msg":"Time range cannot exceed 7 days."}'
					);
				const rows = all
					.filter(row => row.time >= from && row.time <= to)
					.sort((a, b) => b.time - a.time)
					.slice(0, Number(query.get('limit')));
				return new Response(JSON.stringify(rows));
			}) as typeof fetch;
		};

		it('reads fills of a trade older than a week', async () => {
			const now = Date.now();
			serve([trade(1, now - 16 * DAY), trade(2, now - 9 * DAY), trade(3, now)]);
			const client = new WeexClient(config);
			const fills = await client.fills('XUSDT', now - 16 * DAY - 1000);
			expect(fills).toHaveLength(3);
		});

		it('does not lose fills without an id', async () => {
			const now = Date.now();
			const row = { ...trade(1, now), id: undefined };
			serve([row, { ...row, price: '2' }] as never);
			const client = new WeexClient(config);
			expect(await client.fills('XUSDT', now - 1000)).toHaveLength(2);
		});

		it('reads more than one page', async () => {
			const now = Date.now();
			serve(
				Array.from({ length: 250 }, (_, i) =>
					trade(i + 1, now - Math.floor(i / 2) * 1000)
				)
			);
			const client = new WeexClient(config);
			const fills = await client.fills('XUSDT', now - DAY);
			expect(fills).toHaveLength(250);
		});
	});
});
