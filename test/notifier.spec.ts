import { BotApi, BotError } from '../src/telegram/bot.api';
import { NotifierService, paperMark } from '../src/telegram/notifier.service';
import { skipWaits } from './harness';

function setup(
	notify: (text: string) => Promise<void>,
	account = true,
	enabled = true
) {
	const self: string[] = [];
	const telegram = {
		sendToOwner: async (text: string) => void self.push(text)
	};
	const service = new NotifierService(
		{ dryRun: false, telegram: { notify: account } } as never,
		telegram as never,
		{ enabled, notify } as never
	);
	const delivered = () => (service as any).queue.idle();
	return { service, telegram, self, delivered };
}

it('marks the first line of a paper trade', () => {
	expect(paperMark('one', true)).toBe('one · <i>paper</i>');
	expect(paperMark('one\ntwo', true)).toBe('one · <i>paper</i>\ntwo');
	expect(paperMark('one', false)).toBe('one');
});

describe('NotifierService', () => {
	afterEach(() => {
		jest.restoreAllMocks();
		jest.useRealTimers();
	});

	it('does not hold up trading while Telegram is slow', async () => {
		const { service } = setup(() => new Promise(() => undefined));
		const done = await Promise.race([
			service.send('closing').then(() => 'sent'),
			new Promise(resolve => setTimeout(() => resolve('waited'), 50))
		]);
		expect(done).toBe('sent');
	});

	it('keeps the order of messages', async () => {
		const got: string[] = [];
		const { service, delivered } = setup(async text => {
			await new Promise(resolve => setTimeout(resolve, got.length ? 0 : 20));
			got.push(text);
		});
		await service.send('one');
		await service.send('two');
		await delivered();
		expect(got).toEqual(['one', 'two']);
	});

	it('tries again when the Bot API fails for a moment', async () => {
		skipWaits();
		let calls = 0;
		const got: string[] = [];
		const { service, self, delivered } = setup(async text => {
			if (++calls < 3) throw new Error('Bad Gateway');
			got.push(text);
		});
		await service.send('stop moved');
		await delivered();
		expect(got).toEqual(['stop moved']);
		expect(self).toEqual([]);
	});

	it('waits as long as Telegram asks', async () => {
		const waits = skipWaits();
		let calls = 0;
		const { service, delivered } = setup(async () => {
			if (++calls === 1) throw new BotError('Too Many Requests', 429, 7000);
		});
		await service.send('stop moved');
		await delivered();
		expect(waits.mock.calls.map(call => call[1])).toContain(7000);
	});

	it('writes from the account when the bot stays down', async () => {
		skipWaits();
		const { service, self, delivered } = setup(async () => {
			throw new Error('Bad Gateway');
		});
		await service.send('stop moved');
		await delivered();
		expect(self).toEqual(['stop moved']);
	});

	it('does not repeat a message that Telegram refuses', async () => {
		skipWaits();
		let calls = 0;
		const { service, self, delivered } = setup(async () => {
			calls++;
			throw new BotError('Forbidden: bot was blocked by the user', 403);
		});
		await service.send('stop moved');
		await delivered();
		expect(calls).toBe(1);
		expect(self).toEqual(['stop moved']);
	});

	it('says how late a message is', async () => {
		skipWaits();
		const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
		let calls = 0;
		const got: string[] = [];
		const { service, delivered } = setup(async text => {
			if (++calls === 1) {
				now.mockReturnValue(1_000_000 + 3 * 60_000);
				throw new Error('Bad Gateway');
			}
			got.push(text);
		});
		await service.send('open RIVER by hand');
		await delivered();
		expect(got).toHaveLength(1);
		expect(got[0]).toMatch(/^open RIVER by hand\n.*3 min/s);
	});

	it('repeats only the part of a long message that failed', async () => {
		skipWaits();
		let calls = 0;
		const got: string[] = [];
		const { service, delivered } = setup(async text => {
			if (++calls === 2) throw new Error('Bad Gateway');
			got.push(text[0]!);
		});
		await service.send(`${'a'.repeat(3000)}\n${'b'.repeat(3000)}`);
		await delivered();
		expect(got).toEqual(['a', 'b']);
	});

	it('does not wait long for every message while the bot is down', async () => {
		skipWaits();
		let calls = 0;
		const { service, delivered } = setup(async () => {
			calls++;
			throw new Error('Bad Gateway');
		});
		await service.send('one');
		await delivered();
		const first = calls;
		await service.send('two');
		await delivered();
		expect(calls).toBe(first + 1);
	});

	it('keeps every message until Telegram is back, and sends it once', async () => {
		skipWaits();
		let failures = 40;
		const got: string[] = [];
		const { service, telegram, delivered } = setup(async text => {
			if (failures-- > 0) throw new Error('Bad Gateway');
			got.push(text);
		});
		telegram.sendToOwner = async () => {
			throw new Error('not connected');
		};
		await service.send('closed');
		await service.alert('stop', 'no stop on WEEX');
		await service.alert('stop', 'no stop on WEEX');
		await delivered();
		expect(got).toEqual(['closed', 'no stop on WEEX']);
	});

	it.each([
		['Telegram refuses it both ways', true],
		['there is no other way', false]
	])('drops a message when %s, the next one goes out', async (_, notify) => {
		skipWaits();
		const got: string[] = [];
		const { service, telegram, delivered } = setup(async text => {
			if (text === 'bad') throw new BotError('Bad Request', 400);
			got.push(text);
		}, notify);
		const account = jest.fn(async () => {
			throw Object.assign(new Error('MESSAGE_EMPTY'), { code: 400 });
		});
		telegram.sendToOwner = account;
		await service.alert('key', 'bad');
		await service.send('good');
		await delivered();
		expect(got).toEqual(['good']);
		expect(account).toHaveBeenCalledTimes(notify ? 1 : 0);
	});

	it('writes from the account when there is no bot', async () => {
		const notify = jest.fn();
		const { service, self, delivered } = setup(notify, true, false);
		await service.send('closed');
		await delivered();
		expect(self).toEqual(['closed']);
		expect(notify).not.toHaveBeenCalled();
	});

	it('waits for the account when the owner blocked the bot', async () => {
		skipWaits();
		const { service, telegram, self, delivered } = setup(async () => {
			throw new BotError('Forbidden: bot was blocked by the user', 403);
		});
		let failures = 5;
		telegram.sendToOwner = async text => {
			if (failures-- > 0) throw new Error('not connected');
			self.push(text);
		};
		await service.send('closed');
		await delivered();
		expect(self).toEqual(['closed']);
	});

	it('does not repeat an alert that the owner has', async () => {
		const got: string[] = [];
		const { service, delivered } = setup(async text => void got.push(text));
		for (let check = 0; check < 3; check++) {
			await service.alert('stop', 'no stop on WEEX');
			await delivered();
		}
		expect(got).toEqual(['no stop on WEEX']);
	});

	it('repeats an alert when the trouble was over in between', async () => {
		const got: string[] = [];
		const { service, delivered } = setup(async text => void got.push(text));
		await service.onAlert({ key: 'telegram', text: 'deaf' });
		await service.alert('other', 'no stop');
		await service.onAlert({ key: 'telegram', text: 'reads again', over: true });
		await service.onAlert({ key: 'telegram', text: 'deaf' });
		await service.alert('other', 'no stop');
		await delivered();
		expect(got).toEqual(['deaf', 'no stop', 'reads again', 'deaf']);
	});

	it('does not collect messages without end while Telegram is down', async () => {
		let open = () => undefined as void;
		const back = new Promise<void>(resolve => (open = resolve));
		const got: string[] = [];
		const { service, delivered } = setup(async text => {
			await back;
			got.push(text);
		});
		for (let n = 1; n <= 250; n++) await service.send(String(n));
		await service.alert('stop', 'no stop on WEEX');
		open();
		await delivered();
		expect(got).toHaveLength(200);
		await service.alert('stop', 'no stop on WEEX');
		await delivered();
		expect(got.at(-1)).toBe('no stop on WEEX');
	});

	it('repeats an alert that never reached the owner', async () => {
		skipWaits();
		let refuse = true;
		const got: string[] = [];
		const { service, telegram, delivered } = setup(async text => {
			if (refuse) throw new BotError('Forbidden', 403);
			got.push(text);
		});
		telegram.sendToOwner = async () => {
			throw Object.assign(new Error('PEER_ID_INVALID'), { code: 400 });
		};
		await service.alert('stop', 'no stop on WEEX');
		await delivered();
		refuse = false;
		await service.alert('stop', 'no stop on WEEX');
		await service.alert('stop', 'no stop on WEEX');
		await delivered();
		expect(got).toEqual(['no stop on WEEX']);
	});

	it('does not wait for the next try at shutdown', async () => {
		jest.useFakeTimers();
		const notify = jest.fn(async () => {
			throw new Error('Bad Gateway');
		});
		const { service, telegram, delivered } = setup(notify);
		telegram.sendToOwner = async () => {
			throw new Error('not connected');
		};
		await service.send('one');
		await service.send('two');
		await jest.advanceTimersByTimeAsync(0);
		// Without a single second passing
		await service.beforeApplicationShutdown();
		await delivered();
		expect(notify.mock.calls.length).toBeLessThanOrEqual(3);
	});

	it('does not wait for a dead Telegram forever at shutdown', async () => {
		skipWaits();
		const { service } = setup(() => new Promise(() => undefined));
		await service.send('closing');
		await expect(service.beforeApplicationShutdown()).resolves.toBeUndefined();
	});
});

describe('BotApi', () => {
	const api = new BotApi(
		{ bot: { token: 'token', ownerId: '1' } } as never,
		{} as never
	);

	afterEach(() => jest.restoreAllMocks());

	it('says how long to wait after too many requests', async () => {
		jest.spyOn(global, 'fetch').mockResolvedValue(
			Response.json(
				{
					ok: false,
					error_code: 429,
					description: 'Too Many Requests: retry after 5',
					parameters: { retry_after: 5 }
				},
				{ status: 429 }
			)
		);
		await expect(api.notify('x')).rejects.toMatchObject({
			code: 429,
			retryAfterMs: 5000
		});
	});

	it('names the status when the answer is a web page', async () => {
		jest
			.spyOn(global, 'fetch')
			.mockResolvedValue(new Response('<html>', { status: 502 }));
		await expect(api.notify('x')).rejects.toThrow(/502/);
	});
});
