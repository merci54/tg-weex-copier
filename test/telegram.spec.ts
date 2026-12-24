import { TelegramService } from '../src/telegram/telegram.service';
import { fakePrisma, skipWaits } from './harness';

const CHANNEL = 555;
const HOUR = 3600;

const now = () => Math.floor(Date.now() / 1000);

function post(id: number, text: string, extra: object = {}, topic = 2) {
	return {
		className: 'Message',
		id,
		message: text,
		date: now() - 60,
		peerId: { className: 'PeerChannel', channelId: CHANNEL },
		replyTo: {
			className: 'MessageReplyHeader',
			forumTopic: true,
			replyToMsgId: topic
		},
		...extra
	};
}

function fakeClient(posts: any[]) {
	return {
		connected: true,
		connect: jest.fn(async (): Promise<unknown> => true),
		destroy: jest.fn(async () => undefined),
		disconnect: jest.fn(async () => undefined),
		invoke: jest.fn(async (..._args: any[]): Promise<unknown> => ({})),
		getMe: async () => ({ id: 777 }),
		getDialogs: jest.fn(async () => []),
		getEntity: jest.fn(async (): Promise<any> => ({ id: CHANNEL, title: 'F' })),
		getMessages: jest.fn(
			async (_peer: unknown, { minId = 0, replyTo }: any): Promise<any[]> =>
				posts.filter(
					item =>
						item.id > minId &&
						(!replyTo || item.replyTo?.replyToMsgId === replyTo)
				)
		),
		updates: {
			watch: jest.fn(
				(..._args: any[]) =>
					() =>
						undefined
			),
			catch: jest.fn()
		}
	};
}

function setup(
	topics: (number | null)[] = [2],
	ownerId = '',
	{ session = 'session', forum = '@forum' } = {}
) {
	const prisma = fakePrisma();
	const events: any[] = [];
	const posts: any[] = [];
	const clients: ReturnType<typeof fakeClient>[] = [];
	const service = new TelegramService(
		{
			telegram: {
				apiId: 1,
				apiHash: 'hash',
				session,
				channels: topics.map(topic =>
					topic === null ? forum : `${forum}/${topic}`
				)
			},
			bot: { ownerId }
		} as never,
		prisma as never,
		{
			emit: (name: string, event: any) => events.push({ name, ...event })
		} as never
	);
	const client = fakeClient(posts);
	const create = jest.fn(() => {
		clients.push(client);
		return client;
	});
	Object.assign(service, { createClient: create });
	const pass = () => (service as any).pass() as Promise<void>;
	const live = (message: any, edited = false) =>
		client.updates.watch.mock.calls[0]![1]({
			className: edited
				? 'UpdateEditChannelMessage'
				: 'UpdateNewChannelMessage',
			message
		});
	const save = (messageId: number, text: string, topic = 2) =>
		prisma.rawMessage.create({
			data: {
				channelId: 1,
				messageId: BigInt(messageId),
				text,
				topic,
				version: 1,
				postedAt: new Date()
			}
		});
	const received = () =>
		events.filter(event => event.name === 'message.received');
	const alerts = () =>
		events.filter(event => event.name === 'alert').map(event => event.text);
	return {
		service,
		prisma,
		posts,
		client,
		create,
		pass,
		live,
		save,
		received,
		alerts
	};
}

describe('TelegramService', () => {
	afterEach(() => jest.restoreAllMocks());

	describe('reading again', () => {
		it('finds an edit that was missed while offline', async () => {
			const t = setup();
			await t.save(10, '#RIVER LONG, цели позже');
			t.posts.push(
				post(10, '#RIVER LONG стоп 0.9 цели 1.1', { editDate: now() })
			);
			await t.pass();
			await t.pass();
			expect(t.received()).toHaveLength(1);
			expect(t.received()[0]).toMatchObject({
				edited: true,
				editedAt: expect.any(Date),
				previous: '#RIVER LONG, цели позже'
			});
		});

		it('finds a post that was not saved before a later one', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.save(12, 'c');
			t.posts.push(post(10, 'a'), post(11, 'b'), post(12, 'c'));
			await t.pass();
			expect(t.received().map(event => event.text)).toEqual(['b']);
		});

		it('does not replay an old post it never saw', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.save(12, 'c');
			t.posts.push(post(11, 'b', { date: now() - 24 * HOUR }));
			await t.pass();
			expect(t.received()).toEqual([]);
		});

		it('starts a new topic from now on', async () => {
			const t = setup([2, 3]);
			await t.save(10, 'a', 2);
			t.posts.push(post(9, 'old', {}, 3), post(11, 'new', {}, 3));
			await t.pass();
			expect(t.received().map(event => event.text)).toEqual(['new']);
		});

		it('misses nothing in a topic that has had no posts yet', async () => {
			const t = setup([2, 3]);
			await t.save(5, 'last of the topic 2');
			await t.pass();
			t.posts.push(
				post(10, 'missed in the topic 3', {}, 3),
				post(11, 'missed in the topic 2')
			);
			await t.pass();
			const texts = t.received().map(event => event.text);
			expect(texts.sort()).toEqual([
				'missed in the topic 2',
				'missed in the topic 3'
			]);
		});

		it('reads what was missed even when a live post came first', async () => {
			const t = setup();
			await t.save(10, 'a');
			t.client.updates.watch.mockImplementation((_peers, handler) => {
				void handler({
					className: 'UpdateNewChannelMessage',
					message: post(20, 'live')
				});
				return () => undefined;
			});
			t.posts.push(post(11, 'missed', { date: now() - 24 * HOUR }));
			await t.pass();
			const texts = t.received().map(event => event.text);
			expect(texts.sort()).toEqual(['live', 'missed']);
		});

		it('reads the other topics when one fails', async () => {
			const t = setup([2, 3]);
			await t.save(10, 'a', 2);
			await t.save(11, 'b', 3);
			t.posts.push(post(12, 'c', {}, 3));
			t.client.getMessages.mockRejectedValueOnce(new Error('FLOOD_WAIT_12'));
			await t.pass();
			expect(t.received().map(event => event.text)).toEqual(['c']);
		});

		it('does not start twice at the same time', async () => {
			const t = setup();
			await t.save(10, 'a');
			await Promise.all([t.pass(), t.pass()]);
			expect(t.client.getMessages).toHaveBeenCalledTimes(1);
		});

		it('reads nothing old on the very first start', async () => {
			const t = setup();
			t.posts.push(post(9, 'an old signal'));
			await t.pass();
			await t.pass();
			expect(t.received()).toEqual([]);
		});

		it('takes only posts of the general topic for it', async () => {
			const t = setup([1]);
			await t.save(10, 'a', 1);
			t.posts.push(
				post(11, 'general', { replyTo: undefined }),
				post(12, 'another topic', {}, 2)
			);
			await t.pass();
			expect(t.received().map(event => event.text)).toEqual(['general']);
		});

		it('does not read the same posts over and over', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			for (let id = 11; id <= 90; id++) await t.live(post(id, `post ${id}`));
			await t.pass();
			expect(t.client.getMessages.mock.calls.at(-1)![1].minId).toBe(40);
		});

		it.each([
			[299, 0],
			[300, 1]
		])('with %i missed posts sends %i warnings', async (count, warnings) => {
			const t = setup();
			await t.save(10, 'a');
			for (let id = 11; id < 11 + count; id++) t.posts.push(post(id, `${id}`));
			await t.pass();
			expect(t.received()).toHaveLength(count);
			expect(
				t.alerts().filter(text => /more than 300 posts in topic 2/.test(text))
			).toHaveLength(warnings);
		});

		it('gives up on a request without an answer', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			skipWaits();
			t.client.getMessages.mockReturnValueOnce(new Promise(() => undefined));
			await t.pass();
			t.posts.push(post(11, 'b'));
			await t.pass();
			expect(t.received().map(event => event.text)).toEqual(['b']);
		});
	});

	describe('live posts', () => {
		it('treats a fresh post first seen through an edit as new', async () => {
			const t = setup();
			await t.pass();
			await t.live(post(12, 'Стоп в бу'), true);
			expect(t.received()[0].edited).toBe(false);
		});

		it('leaves an old post first seen through an edit alone', async () => {
			const t = setup();
			await t.pass();
			await t.live(post(12, 'Стоп в бу', { date: now() - 24 * HOUR }), true);
			expect(t.received()[0].edited).toBe(true);
		});

		it('does not go back to an older version of a post', async () => {
			const t = setup();
			await t.save(10, 'стоп 0.9');
			await t.pass();
			t.client.getMessages.mockImplementationOnce(async () => {
				// The next edit comes live while the pass waits for its answer
				await t.live(post(10, 'стоп 0.97', { editDate: now() }), true);
				return [post(10, 'стоп 0.95', { editDate: now() - 40 })];
			});
			await t.pass();
			expect(t.received().map(event => event.text)).toEqual(['стоп 0.97']);
		});

		it('come only from the wanted topics', async () => {
			const t = setup([2, 3]);
			await t.pass();
			const peerId = { className: 'PeerChannel', channelId: CHANNEL + 1 };
			await t.live(post(12, 'wanted', {}, 3));
			await t.live(post(13, 'another topic', {}, 7));
			await t.live(post(14, 'another channel', { peerId }));
			await t.live(post(15, 'pinned', { className: 'MessageService' }));
			await t.live(post(16, ''));
			expect(t.received()).toEqual([
				expect.objectContaining({ text: 'wanted', topic: 3, editedAt: null })
			]);
			expect(t.alerts()).toEqual([]);
		});

		it.each([[[null]], [[null, 2]], [[2, null]]])(
			'come from every topic when the whole forum is read: %j',
			async topics => {
				const t = setup(topics);
				await t.pass();
				await t.live(post(12, 'any', {}, 7));
				expect(t.received()).toEqual([
					expect.objectContaining({ text: 'any', topic: null })
				]);
			}
		);

		it('are taken once, a reaction is not an edit', async () => {
			const t = setup();
			await t.pass();
			await t.live(post(12, 'Стоп в бу'));
			await t.live(post(12, 'Стоп в бу', { editDate: now() }), true);
			expect(t.received()).toHaveLength(1);
			expect(t.prisma.rawMessage.rows).toHaveLength(1);
		});

		it('know the post they answer', async () => {
			const t = setup();
			await t.pass();
			const replyTo = {
				className: 'MessageReplyHeader',
				forumTopic: true,
				replyToTopId: 2,
				replyToMsgId: 10
			};
			await t.live(post(12, 'Стоп в бу', { replyTo }));
			await t.live(post(13, 'Доброе утро'));
			expect(t.received().map(event => event.replyToId)).toEqual([10n, null]);
		});

		it('are read again when the database fails', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			jest
				.spyOn(t.prisma.rawMessage, 'create')
				.mockRejectedValueOnce(new Error('database is down'));
			t.posts.push(post(11, 'b'));
			await t.live(post(11, 'b'));
			expect(t.received()).toEqual([]);
			expect(t.alerts().join()).toMatch(/not saved.*database is down/);
			await t.pass();
			expect(t.received()).toHaveLength(1);
		});

		it('are left to the copy of the bot that saved them first', async () => {
			const t = setup();
			await t.pass();
			jest
				.spyOn(t.prisma.rawMessage, 'create')
				.mockRejectedValueOnce(
					Object.assign(new Error('Unique constraint'), { code: 'P2002' })
				);
			await t.live(post(11, 'b'));
			expect(t.received()).toEqual([]);
			expect(t.alerts()).toEqual([]);
		});

		it('takes no more posts once the bot is stopping', async () => {
			const t = setup();
			await t.pass();
			t.service.onModuleDestroy();
			await t.live(post(12, 'Стоп в бу'));
			expect(t.prisma.rawMessage.rows).toEqual([]);
		});
	});

	describe('trouble', () => {
		it('alerts after several failures and says when it works again', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			t.client.getMessages.mockRejectedValue(new Error('TIMEOUT'));
			await t.pass();
			await t.pass();
			expect(t.alerts()).toEqual([]);
			await t.pass();
			expect(t.alerts()).toHaveLength(1);
			expect(t.alerts()[0]).toMatch(/topic 2.*TIMEOUT/s);
			t.client.getMessages.mockResolvedValue([]);
			await t.pass();
			await t.pass();
			expect(t.alerts()).toHaveLength(2);
			expect(t.alerts()[1]).toMatch(/again/);
		});

		it('does not flood the owner when the reading works only now and then', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			for (let pass = 1; pass <= 40; pass++) {
				if (pass % 4)
					t.client.getMessages.mockRejectedValue(new Error('TIMEOUT'));
				else t.client.getMessages.mockResolvedValue([]);
				await t.pass();
			}
			expect(t.alerts().join('\n')).not.toMatch(/again/);
		});

		it('is named with the same words however long Telegram makes it wait', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			for (let left = 3600; left > 3300; left -= 60) {
				t.client.getMessages.mockRejectedValue(
					Object.assign(new Error(`Please wait ${left} seconds`), {
						code: 420,
						seconds: left
					})
				);
				await t.pass();
			}
			expect(new Set(t.alerts()).size).toBe(1);
			expect(t.alerts()[0]).toMatch(/topic 2.*pause/s);
		});

		it('counts a lost connection as trouble without waiting for it', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			t.client.connected = false;
			t.client.getMessages.mockClear();
			for (let pass = 0; pass < 3; pass++) await t.pass();
			expect(t.client.getMessages).not.toHaveBeenCalled();
			expect(t.alerts()).toHaveLength(1);
			expect(t.service.connected).toBe(false);
		});
	});

	describe('a dead connection', () => {
		it('is replaced by a new one after a while', async () => {
			const t = setup();
			await t.save(10, 'a');
			await t.pass();
			t.client.connected = false;
			for (let pass = 0; pass < 10; pass++) await t.pass();
			expect(t.client.destroy).toHaveBeenCalledTimes(1);
			t.client.connected = true;
			t.posts.push(post(11, 'b'));
			await t.pass();
			expect(t.create).toHaveBeenCalledTimes(2);
			expect(t.client.updates.watch).toHaveBeenCalledTimes(2);
			expect(t.received().map(event => event.text)).toEqual(['b']);
		});

		it('is replaced when no request gets an answer', async () => {
			const t = setup([2, 3]);
			await t.save(10, 'a', 2);
			await t.pass();
			t.client.getMessages.mockRejectedValue(new Error('TIMEOUT'));
			for (let pass = 0; pass < 9; pass++) await t.pass();
			expect(t.client.destroy).not.toHaveBeenCalled();
			await t.pass();
			expect(t.client.destroy).toHaveBeenCalledTimes(1);
		});

		it('is not suspected when only one topic is gone', async () => {
			const t = setup([2, 3]);
			await t.save(10, 'a', 2);
			await t.pass();
			t.client.getMessages.mockImplementation(async (_peer, options) => {
				if (options.replyTo === 3) throw new Error('TOPIC_DELETED');
				return [];
			});
			for (let pass = 0; pass < 12; pass++) await t.pass();
			expect(t.client.destroy).not.toHaveBeenCalled();
			expect(t.create).toHaveBeenCalledTimes(1);
		});
	});

	describe('a message to the owner', () => {
		const refuse = (message: string, code: number) =>
			Object.assign(new Error(message), { code });

		it('is given up by the client itself, not only by the bot', async () => {
			const t = setup();
			await t.pass();
			t.client.invoke.mockClear();
			await t.service.sendToOwner('🛡 <b>RIVER</b>: stop &lt;moved&gt;');
			expect(t.client.invoke).toHaveBeenCalledTimes(1);
			const [request, dc, options] = t.client.invoke.mock.calls[0] as any[];
			expect(request.message).toBe('🛡 RIVER: stop <moved>');
			expect(request.entities).toMatchObject([
				{ className: 'MessageEntityBold', length: 5 }
			]);
			expect(dc).toBeUndefined();
			// Otherwise every try stays in its queue and they all arrive later
			expect(options.timeout).toBeGreaterThan(0);
		});

		it('goes to the owner first and then to the own chat', async () => {
			const t = setup([2], '5');
			await t.pass();
			t.client.invoke.mockClear();
			t.client.invoke.mockRejectedValueOnce(refuse('PEER_ID_INVALID', 400));
			await t.service.sendToOwner('hello');
			const peers = t.client.invoke.mock.calls.map(
				([request]: any[]) => request.peer
			);
			expect(peers).toHaveLength(2);
			expect(String(peers[0])).toBe('5');
			expect(peers[1]).toMatchObject({ className: 'InputPeerSelf' });
		});

		it.each(['', '777'])(
			'goes to the own chat at once when the owner is "%s"',
			async owner => {
				const t = setup([2], owner);
				await t.pass();
				t.client.invoke.mockClear();
				await t.service.sendToOwner('hello');
				expect(t.client.invoke).toHaveBeenCalledTimes(1);
				const [request] = t.client.invoke.mock.calls[0] as any[];
				expect(request.peer).toMatchObject({ className: 'InputPeerSelf' });
			}
		);

		it('is not tried on the second address without a connection', async () => {
			const t = setup([2], '5');
			await t.pass();
			t.client.invoke.mockClear();
			t.client.invoke.mockRejectedValue(new Error('RPC timed out'));
			await expect(t.service.sendToOwner('hello')).rejects.toThrow('timed out');
			expect(t.client.invoke).toHaveBeenCalledTimes(1);
		});

		it('fails at once before the first connection', async () => {
			const t = setup();
			await expect(t.service.sendToOwner('hello')).rejects.toThrow(
				'not connected'
			);
		});
	});

	describe('start', () => {
		it('is not possible without a session', async () => {
			const t = setup([2], '', { session: '' });
			t.service.onApplicationBootstrap();
			await t.service.ready;
			expect(t.create).not.toHaveBeenCalled();
			expect(t.service.problems.join()).toContain('TG_SESSION');
		});

		it('says when there is nothing to read', async () => {
			const t = setup([]);
			t.service.onApplicationBootstrap();
			await t.service.ready;
			t.service.onModuleDestroy();
			expect(t.service.problems.join()).toContain('TG_CHANNELS');
			expect(t.service.connected).toBe(false);
		});

		it.each([
			['@forum', 0],
			['-100555', 1]
		])('loads the chats for %s %i times', async (forum, times) => {
			const t = setup([2], '', { forum });
			await t.pass();
			await t.pass();
			expect(t.client.getDialogs).toHaveBeenCalledTimes(times);
		});

		it('saves the name of the channel', async () => {
			const t = setup();
			t.client.getEntity.mockResolvedValueOnce({
				id: CHANNEL,
				title: 'Forum',
				username: 'forum'
			});
			await t.pass();
			expect(t.prisma.channel.rows[0]).toMatchObject({
				tgId: BigInt(CHANNEL),
				title: 'Forum',
				username: 'forum'
			});
		});

		it('does not hold up trading while Telegram is silent', () => {
			const t = setup();
			let answer: (value?: unknown) => void = () => undefined;
			t.client.connect.mockReturnValue(
				new Promise(resolve => (answer = resolve))
			);
			expect(t.service.onApplicationBootstrap()).toBeUndefined();
			t.service.onModuleDestroy();
			answer();
		});

		it('keeps trying until Telegram answers', async () => {
			const t = setup();
			await t.save(10, 'a');
			t.posts.push(post(11, 'b'));
			t.client.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
			await t.pass();
			expect(t.service.connected).toBe(false);
			expect(t.service.problems.join()).toContain('ECONNREFUSED');
			expect(t.client.destroy).toHaveBeenCalled();
			await t.pass();
			expect(t.create).toHaveBeenCalledTimes(2);
			expect(t.service.connected).toBe(true);
			expect(t.service.problems).toEqual([]);
			expect(t.received()).toHaveLength(1);
		});

		it('opens a topic later when it failed at first', async () => {
			const t = setup([2, 3]);
			await t.save(10, 'a', 2);
			await t.save(11, 'b', 3);
			t.posts.push(post(12, 'c', {}, 3));
			t.client.getEntity
				.mockResolvedValueOnce({ id: CHANNEL, title: 'F' })
				.mockRejectedValueOnce(new Error('TIMEOUT'));
			await t.pass();
			expect(t.service.problems.join()).toMatch(/forum\/3.*TIMEOUT/);
			expect(t.received()).toEqual([]);
			await t.pass();
			expect(t.service.problems).toEqual([]);
			expect(t.received()).toHaveLength(1);
			expect(t.client.updates.watch).toHaveBeenCalledTimes(1);
		});

		it('calls the session bad only when Telegram says so', async () => {
			const t = setup();
			t.client.invoke.mockRejectedValueOnce(new Error('TIMEOUT'));
			await t.pass();
			expect(t.service.problems.join()).not.toContain('TG_SESSION');
			t.client.invoke.mockRejectedValueOnce(
				Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { code: 401 })
			);
			await t.pass();
			expect(t.service.problems.join()).toContain('TG_SESSION');
		});
	});
});
