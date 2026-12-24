import { TradingLock } from '../src/common/serial';
import { parseMessage } from '../src/parser/signal.parser';
import { SettingsService } from '../src/signals/settings.service';
import { SignalsService } from '../src/signals/signals.service';
import { BY_HAND } from '../src/trading/trading.constants';
import { fakePrisma, skipWaits } from './harness';

const SIGNAL = '#RIVER LONG\nВход: по рынку\nСтоп: 0.9\nЦели: 1.1, 1.2';
const UNFINISHED = '#RIVER LONG\nВход: по рынку\nСтоп: 0.9\nЦели:';

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

function setup() {
	const prisma = fakePrisma();
	const events: any[] = [];
	const sent: string[] = [];
	const push = async (text: string) => void sent.push(text);
	const service = new SignalsService(
		prisma as never,
		{
			emitAsync: async (name: string, event: any) =>
				void events.push({ name, ...event })
		} as never,
		{ send: push, alert: (_key: string, text: string) => push(text) } as never,
		new TradingLock(),
		new SettingsService(prisma as never),
		{ ai: { apiKey: '', model: '' }, risk: { maxSignalAgeMin: 5 } } as never
	);
	const texts = new Map<number, string>();
	const say = async (
		messageId: number,
		text: string,
		extra: { replyToId?: number; ageMin?: number; editedMin?: number } = {}
	) => {
		const previous = texts.get(messageId) ?? null;
		texts.set(messageId, text);
		const post = {
			channelId: 1,
			messageId: BigInt(messageId),
			replyToId: extra.replyToId ? BigInt(extra.replyToId) : null,
			topic: 2,
			text,
			postedAt: minutesAgo(extra.ageMin ?? 0),
			editedAt: previous === null ? null : minutesAgo(extra.editedMin ?? 0)
		};
		const { id: rawId } = await prisma.rawMessage.create({ data: post });
		await service.onMessage({
			...post,
			rawId,
			previous,
			edited: previous !== null
		});
	};
	const open = (stopPrice: number, extra: object = {}) =>
		prisma.position.create({
			data: {
				signalId: 1,
				symbol: 'RIVERUSDT',
				side: 'LONG',
				status: 'OPEN',
				stopPrice,
				...extra
			}
		});
	const signals = () => events.filter(event => event.name === 'signal.parsed');
	const updates = () => events.filter(event => event.name === 'update.parsed');
	return { service, prisma, sent, say, open, signals, updates };
}

describe('SignalsService', () => {
	afterEach(() => jest.restoreAllMocks());

	it('passes the post and a link to it along', async () => {
		const t = setup();
		await t.prisma.channel.create({ data: { tgId: 4420092385n } });
		await t.say(10, SIGNAL);
		await t.say(11, 'Стоп в бу');
		expect(t.signals()[0].text).toBe(
			`${SIGNAL}\nhttps://t.me/c/4420092385/2/10`
		);
		expect(t.updates()[0].text).toBe(
			'Стоп в бу\nhttps://t.me/c/4420092385/2/11'
		);
	});

	it('asks the owner about a doubtful close when Claude is off', async () => {
		const t = setup();
		await t.say(10, SIGNAL);
		await t.open(0.9);
		await t.say(11, 'Закрыл у второй цели', { replyToId: 10 });
		expect(t.updates()).toHaveLength(0);
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toMatch(/Nothing is done.*CLOSE.*второй цели/s);
	});

	it('follows a reply to a reply up to the signal', async () => {
		const t = setup();
		await t.say(10, SIGNAL);
		await t.say(11, 'Красиво идём', { replyToId: 10 });
		await t.say(12, 'Стоп в бу', { replyToId: 11 });
		expect(t.updates()).toMatchObject([{ signalId: 1 }]);
	});

	it('tries once more when the database is away for a moment', async () => {
		skipWaits();
		const t = setup();
		await t.say(10, SIGNAL);
		const find = t.prisma.signal.findUnique;
		t.prisma.signal.findUnique = (async () => {
			t.prisma.signal.findUnique = find;
			throw new Error('no database');
		}) as never;
		await t.say(11, 'Стоп в бу', { replyToId: 10 });
		expect(t.updates()).toMatchObject([
			{ signalId: 1, update: { action: 'BREAKEVEN' } }
		]);
		expect(t.sent).toEqual([]);
	});

	it('waits while the database restarts', async () => {
		skipWaits();
		const t = setup();
		await t.say(10, SIGNAL);
		const find = t.prisma.signal.findUnique;
		let calls = 0;
		t.prisma.signal.findUnique = ((args: never) => {
			if (++calls <= 3) throw new Error('no database');
			return find(args);
		}) as never;
		await t.say(11, 'Стоп в бу', { replyToId: 10 });
		expect(t.updates()).toHaveLength(1);
		expect(t.sent).toEqual([]);
	});

	it('does not lose a command when the search for its signal fails', async () => {
		skipWaits();
		const t = setup();
		await t.say(10, SIGNAL);
		const find = t.prisma.signal.findUnique;
		let calls = 0;
		t.prisma.signal.findUnique = ((args: never) => {
			if (++calls === 2) throw new Error('no database');
			return find(args);
		}) as never;
		await t.say(11, 'Стоп в бу', { replyToId: 10 });
		expect(t.updates()).toHaveLength(1);
	});

	it('cuts a long post in its messages', async () => {
		const t = setup();
		await t.say(10, `${SIGNAL}\n${'а'.repeat(600)}`);
		expect(t.signals()[0].text).toMatch(/^#RIVER LONG/);
		expect(t.signals()[0].text).toHaveLength(501);
	});

	it('trades a signal whose row was saved without an answer', async () => {
		skipWaits();
		const t = setup();
		const { create } = t.prisma.signal;
		t.prisma.signal.create = (async (args: never) => {
			t.prisma.signal.create = create;
			await create(args);
			throw new Error('connection lost');
		}) as never;
		await t.say(10, SIGNAL);
		expect(t.signals()).toHaveLength(1);
		expect(t.prisma.signal.rows).toHaveLength(1);
	});

	it('trades a completed signal whose row was saved without an answer', async () => {
		skipWaits();
		const t = setup();
		await t.say(10, UNFINISHED);
		const { create } = t.prisma.signal;
		t.prisma.signal.create = (async (args: never) => {
			t.prisma.signal.create = create;
			await create(args);
			throw new Error('connection lost');
		}) as never;
		await t.say(10, SIGNAL);
		expect(t.signals()).toHaveLength(1);
		expect(t.prisma.signal.rows).toHaveLength(1);
	});

	it('shows the post when the database stays away', async () => {
		skipWaits();
		const t = setup();
		t.prisma.signal.findUnique = (async () => {
			throw new Error('no database');
		}) as never;
		await t.say(11, 'Стоп в бу');
		expect(t.updates()).toEqual([]);
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]).toMatch(/by hand.*no database.*Стоп в бу/s);
	});

	describe('an edited signal', () => {
		it('is tried again when nothing was opened for the first version', async () => {
			const t = setup();
			await t.say(10, SIGNAL.replace('0.9', '9'));
			await t.say(10, SIGNAL.replace('Стоп: 0.9', 'Стоп: 0.09'));
			await t.prisma.signal.update({
				where: { id: 1 },
				data: { status: 'SKIPPED', skipReason: 'stop is too far' }
			});
			await t.say(10, SIGNAL);
			expect(t.signals().at(-1).signal).toMatchObject({
				stop: 0.9,
				targets: [1.1, 1.2]
			});
			expect(t.prisma.signal.rows).toHaveLength(1);
			expect(t.prisma.signal.rows[0]).toMatchObject({
				stop: 0.9,
				status: 'NEW',
				skipReason: null
			});
			expect(t.updates()).toEqual([]);
		});

		it('is not tried again when only the wording changed', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(10, `${SIGNAL}\nУдачи!`);
			expect(t.signals()).toHaveLength(1);
			expect(t.sent).toEqual([]);
		});

		it('is silent when only the wording of a limit changed', async () => {
			const t = setup();
			const limit = SIGNAL.replace('по рынку', '0.95');
			await t.say(10, limit);
			await t.open(0.9);
			await t.say(10, `${limit}\nУдачи!`);
			expect(t.updates()).toEqual([]);
			expect(t.sent).toEqual([]);
		});

		it('is not tried again long after the post', async () => {
			const t = setup();
			await t.say(10, SIGNAL, { ageMin: 60 });
			await t.say(10, SIGNAL.replace('0.9', '0.95'), { ageMin: 60 });
			expect(t.signals()).toHaveLength(1);
			expect(t.sent).toEqual([]);
		});

		it('is passed on even late when the owner may hold the coin by hand', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.prisma.signal.update({
				where: { id: 1 },
				data: { status: 'SKIPPED', skipReason: BY_HAND }
			});
			await t.say(10, SIGNAL.replace('0.9', '0.95'), { ageMin: 60 });
			expect(t.signals()).toHaveLength(1);
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/RIVER.*edited.*stop 0\.95.*WEEX/s);
		});

		it('keeps a signal for the owner in mind when it is too old to try again', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.prisma.signal.update({
				where: { id: 1 },
				data: { status: 'SKIPPED', skipReason: BY_HAND }
			});
			await t.say(10, SIGNAL.replace('1.2', '1.2, 1.3'), { ageMin: 7 });
			expect(t.signals()).toHaveLength(1);
			expect(t.prisma.signal.rows[0]!.skipReason).toBe(BY_HAND);
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/edited the signal.*do the same on WEEX/s);
		});

		it('moves the stop at the next edit when the first one was not clear', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			const moved = SIGNAL.replace('0.9', '0.95');
			const read = async () => parseMessage(SIGNAL);
			Object.assign(t.service, { reader: { enabled: true, read } });
			await t.say(10, moved);
			expect(t.updates()).toEqual([]);
			Object.assign(t.service, { reader: { enabled: false } });
			await t.say(10, `${moved}\nУдачи!`);
			expect(t.updates()).toMatchObject([
				{ before: 0.9, update: { price: 0.95 } }
			]);
			await t.say(10, `${moved}\nУдачи всем!`);
			expect(t.updates()).toHaveLength(1);
		});

		it('stays a signal by hand when it can not be opened any more', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			const mark = (skipReason: string) =>
				t.prisma.signal.update({
					where: { id: 1 },
					data: { status: 'SKIPPED', skipReason }
				});
			await mark(BY_HAND);
			jest
				.spyOn((t.service as any).events, 'emitAsync')
				.mockImplementationOnce(() => mark('target is on the wrong side'));
			await t.say(10, SIGNAL.replace('0.9', '0.95'), { ageMin: 3 });
			expect(t.prisma.signal.rows[0]!.skipReason).toBe(BY_HAND);
			expect(t.sent.at(-1)).toMatch(/stop 0\.95.*do the same on WEEX/s);
			await t.say(10, SIGNAL.replace('0.9', '0.99'), { ageMin: 20 });
			expect(t.sent.at(-1)).toMatch(/stop 0\.99.*do the same on WEEX/s);
		});

		it('tells about every new stop of a coin held by hand, and only once', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.prisma.signal.update({
				where: { id: 1 },
				data: { status: 'SKIPPED', skipReason: BY_HAND }
			});
			const moved = SIGNAL.replace('0.9', '0.95');
			await t.say(10, moved, { ageMin: 20 });
			await t.say(10, `${moved}\nУдачи!`, { ageMin: 20 });
			await t.say(10, SIGNAL, { ageMin: 20 });
			expect(t.sent).toHaveLength(2);
			expect(t.sent[0]).toMatch(/stop 0\.95/);
			expect(t.sent[1]).toMatch(/stop 0\.9\)/);
		});

		it('is not opened twice, only its stop is moved', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.say(10, SIGNAL.replace('0.9', '0.95'));
			expect(t.signals()).toHaveLength(1);
			expect(t.updates()).toHaveLength(1);
			expect(t.updates()[0]).toMatchObject({
				signalId: 1,
				before: 0.9,
				update: { action: 'MOVE_STOP', price: 0.95 }
			});
			expect(t.sent).toEqual([]);
		});

		it('never moves the stop to the price of another coin', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.say(
				10,
				'#BLESS LONG\nВход: по рынку\nСтоп: 0.0111\nЦели: 0.012, 0.013'
			);
			expect(t.updates()).toEqual([]);
			expect(t.prisma.signal.rows[0]).toMatchObject({
				symbol: 'RIVER',
				stop: 0.9
			});
			expect(t.sent.join('\n')).toMatch(/RIVER was edited.*BLESS/s);
		});

		it('names another coin and leaves the trade alone', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.say(10, SIGNAL.replace('RIVER', 'BLESS').replace('0.9', '0.8'));
			expect(t.updates()).toEqual([]);
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/RIVER was edited \(symbol BLESS\).*by hand/s);
		});

		it('names a new entry and new targets, but changes nothing', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.say(10, SIGNAL.replace('по рынку', '0.98').replace('1.2', '1.3'));
			expect(t.updates()).toEqual([]);
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/entry 0\.98.*targets 1\.1, 1\.3.*by hand/s);
		});

		it('is compared with its first text, not with what the bot kept', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			// The bot leaves out a target that is out of reach
			await t.prisma.signal.update({
				where: { id: 1 },
				data: { targets: [1.1] }
			});
			await t.say(10, `${SIGNAL}\nУдачи!`);
			expect(t.updates()).toEqual([]);
			expect(t.sent).toEqual([]);
		});

		it('says nothing when its trade is over', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9, { status: 'CLOSED' });
			await t.say(10, SIGNAL.replace('0.9', '0.95').replace('1.1', '1.15'));
			expect(t.signals()).toHaveLength(1);
			expect(t.updates()).toEqual([]);
			expect(t.sent).toEqual([]);
		});

		const ageMin = (date: Date) => (Date.now() - date.getTime()) / 60_000;

		it('is as old as the edit that completed it', async () => {
			const t = setup();
			await t.say(10, UNFINISHED, { ageMin: 8 });
			expect(t.signals()).toEqual([]);
			await t.say(10, SIGNAL, { ageMin: 8 });
			const [{ postedAt, completedAt }] = t.signals();
			expect(ageMin(completedAt)).toBeLessThan(0.1);
			expect(ageMin(postedAt)).toBeCloseTo(8, 1);
		});

		it.each([
			['the post itself is old', UNFINISHED, 180],
			['the first version was complete', SIGNAL.replace('0.9', '0.8'), 8]
		])('is as old as the post when %s', async (_, first, age) => {
			const t = setup();
			await t.say(10, first, { ageMin: age });
			await t.say(10, SIGNAL, { ageMin: age });
			expect(ageMin(t.signals().at(-1).completedAt)).toBeCloseTo(age, 1);
		});
	});

	describe('an edited command', () => {
		it('is applied when the first version had none', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Красиво идём', { replyToId: 10, ageMin: 40 });
			await t.say(11, 'Красиво идём. Стоп в бу', { replyToId: 10, ageMin: 40 });
			expect(t.updates()).toHaveLength(1);
			expect(t.updates()[0].update.action).toBe('BREAKEVEN');
		});

		it('is not repeated when only the wording changed', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Стоп в бу', { replyToId: 10 });
			await t.say(11, 'Стоп в бу!', { replyToId: 10 });
			await t.say(11, 'Стоп в бу!!', { replyToId: 10 });
			expect(t.updates()).toHaveLength(1);
			expect(t.sent).toEqual([]);
		});

		it('does what was added without closing a part twice', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Часть фикс', { replyToId: 10 });
			await t.say(11, 'Часть фикс и стоп в бу', { replyToId: 10 });
			expect(t.updates().map(event => event.update)).toMatchObject([
				{ action: 'PARTIAL', partial: true },
				{ action: 'BREAKEVEN', partial: false }
			]);
			expect(t.sent.join('\n')).toMatch(/edited.*does what is new/);
		});

		it('closes a part that only the edit names', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Стоп в бу', { replyToId: 10 });
			await t.say(11, 'Стоп в бу, фиксирую 50%', { replyToId: 10 });
			expect(t.updates().at(-1).update).toMatchObject({
				action: 'BREAKEVEN',
				partial: true,
				percent: 50
			});
		});

		it('says so when it closes no part again', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Стоп в бу', { replyToId: 10 });
			(t.service as any).commands.clear();
			await t.say(11, 'Стоп в бу, часть фикс', { replyToId: 10 });
			expect(t.updates().at(-1).update.partial).toBe(false);
			expect(t.sent.at(-1)).toMatch(/closes no part, check it by hand/);
		});

		it('still knows after a restart and a chatty edit that it knows nothing', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Красиво идём', { replyToId: 10 });
			(t.service as any).commands.clear();
			await t.say(11, 'Красиво идём!', { replyToId: 10 });
			await t.say(11, 'Красиво идём. Часть фикс', { replyToId: 10 });
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/edited.*by hand/s);
		});

		it('is applied to the other coin when the author corrects it', async () => {
			const t = setup();
			await t.say(11, 'ADA закрыл');
			await t.say(11, 'XRP закрыл');
			expect(t.updates().map(event => event.update.symbol)).toEqual([
				'ADA',
				'XRP'
			]);
			expect(t.sent.at(-1)).toMatch(/CLOSE ADA.*CLOSE XRP/);
		});

		it.each([
			['Фикс 50%', false],
			['Стоп в бу, фиксирую 50%', true]
		])(
			'closes a part once when an edit takes it out: "%s"',
			async (first, restart) => {
				const t = setup();
				await t.say(10, SIGNAL);
				await t.say(11, first, { replyToId: 10 });
				if (restart) (t.service as any).commands.clear();
				await t.say(11, 'Стоп в бу', { replyToId: 10 });
				await t.say(11, 'Стоп в бу, фиксирую 50%', { replyToId: 10 });
				const parts = t.updates().filter(event => event.update.partial);
				expect(parts).toHaveLength(1);
				expect(t.sent.at(-1)).toMatch(/closes no part, check it by hand/);
				const { length } = t.sent;
				await t.say(11, 'Стоп в бу, фиксирую 50%!', { replyToId: 10 });
				expect(t.sent).toHaveLength(length);
				expect(t.updates().filter(event => event.update.partial)).toHaveLength(
					1
				);
			}
		);

		it('is applied when the author adds the coin that was missing', async () => {
			const t = setup();
			await t.say(11, 'Закрыл');
			await t.say(11, 'ADA закрыл');
			expect(t.updates().map(event => event.update.symbol)).toEqual([
				null,
				'ADA'
			]);
		});

		it('is not repeated when a reply only adds its own coin', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Закрыл', { replyToId: 10 });
			await t.say(11, 'RIVER закрыл', { replyToId: 10 });
			expect(t.updates()).toHaveLength(1);
			expect(t.sent).toEqual([]);
		});

		it('only tells about another part', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Фикс 30%', { replyToId: 10 });
			await t.say(11, 'Фикс 50%', { replyToId: 10 });
			expect(t.updates()).toHaveLength(1);
			expect(t.sent.join('\n')).toMatch(/edited.*by hand/s);
		});

		it('carries the stop it named before', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Стоп переношу на 1.0014', { replyToId: 10 });
			await t.say(11, 'Стоп переношу на 1.014', { replyToId: 10 });
			expect(t.updates()).toMatchObject([
				{ before: null, update: { price: 1.0014 } },
				{ before: 1.0014, update: { price: 1.014 } }
			]);
		});

		it('is not applied in an old post about no signal in particular', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.say(11, 'RIVER красиво идёт', { ageMin: 40 });
			await t.say(11, 'RIVER закрыл', { ageMin: 40 });
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/40 min ago.*by hand/s);
		});

		it('is not repeated after a restart either', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Стоп в бу', { replyToId: 10 });
			(t.service as any).commands.clear();
			await t.say(11, 'Стоп в бу!', { replyToId: 10 });
			expect(t.updates()).toHaveLength(1);
			expect(t.sent).toEqual([]);
		});

		it('is applied after a restart when the first version had none', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Красиво идём', { replyToId: 10 });
			(t.service as any).commands.clear();
			await t.say(11, 'Красиво идём. Стоп в бу', { replyToId: 10 });
			expect(t.updates()).toHaveLength(1);
			expect(t.sent).toEqual([]);
		});

		it('closes no part that may be closed already, after a restart', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(11, 'Красиво идём', { replyToId: 10 });
			(t.service as any).commands.clear();
			await t.say(11, 'Красиво идём. Часть фикс', { replyToId: 10 });
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/edited.*by hand/s);
		});

		it('is left alone in an old post the bot never saw', async () => {
			const t = setup();
			const read = jest.fn();
			Object.assign(t.service, { reader: { enabled: true, read } });
			await t.service.onMessage({
				rawId: 1,
				channelId: 1,
				messageId: 5n,
				replyToId: null,
				topic: 2,
				text: 'Стоп в бу',
				postedAt: minutesAgo(5000),
				editedAt: minutesAgo(0),
				previous: null,
				edited: true
			});
			expect(read).not.toHaveBeenCalled();
			expect(t.updates()).toEqual([]);
			expect(t.sent).toEqual([]);
		});
	});

	describe('an old command', () => {
		it('is not applied but shown while a trade is open', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.say(11, 'Закрыл', { replyToId: 10, ageMin: 40 });
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/40 min ago.*by hand.*Закрыл/s);
		});

		it('is old although it was edited before the bot first saw it', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			await t.service.onMessage({
				rawId: 99,
				channelId: 1,
				messageId: 11n,
				replyToId: 10n,
				topic: 2,
				text: 'Закрыл по рынку',
				postedAt: minutesAgo(170),
				editedAt: minutesAgo(3),
				previous: null,
				edited: false
			});
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/170 min ago.*by hand/s);
		});

		it('is shown when the owner may hold the coin by hand', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.prisma.signal.update({
				where: { id: 1 },
				data: { status: 'SKIPPED', skipReason: BY_HAND }
			});
			await t.say(11, 'Закрыл', { replyToId: 10, ageMin: 40 });
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/40 min ago.*by hand.*Закрыл/s);
		});

		it('is only logged when there is nothing to manage', async () => {
			const t = setup();
			await t.say(11, 'Закрыл', { ageMin: 40 });
			expect(t.updates()).toEqual([]);
			expect(t.sent).toEqual([]);
		});
	});

	describe('Claude', () => {
		const ask = (t: ReturnType<typeof setup>, read: () => Promise<unknown>) =>
			Object.assign(t.service, { reader: { enabled: true, read } });
		const commandOf = async (text: string) => {
			const t = setup();
			await t.say(1, text);
			return t.updates()[0];
		};

		it('may overrule a command, the owner of an open trade hears about it', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			ask(t, async () => ({ kind: 'none', reason: 'AI: a question' }));
			await t.say(11, 'Закрываю', { replyToId: 10 });
			expect(t.sent).toEqual([]);
			await t.open(0.9);
			await t.say(12, 'Закрываю', { replyToId: 10 });
			expect(t.updates()).toEqual([]);
			expect(t.sent.join('\n')).toMatch(/CLOSE.*a question.*Закрываю/s);
		});

		it('sees the post that this one replies to', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			const read = jest.fn(async () => null);
			ask(t, read);
			await t.say(11, 'Стоп в бу', { replyToId: 10 });
			await t.say(12, 'Стоп в бу');
			expect(read.mock.calls).toEqual([
				['Стоп в бу', SIGNAL],
				['Стоп в бу', null]
			]);
		});

		it('is not asked about a post without words', async () => {
			const t = setup();
			const read = jest.fn(async () => null);
			ask(t, read);
			await t.say(11, '🔥🔥 100500');
			expect(read).not.toHaveBeenCalled();
		});

		it('is not heard twice when an edit only changes the wording', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			const { update } = await commandOf('Стоп в бу');
			ask(t, async () => update);
			await t.say(11, 'Можно убрать риск', { replyToId: 10 });
			await t.say(11, 'Можно убрать риск!', { replyToId: 10 });
			expect(t.updates()).toHaveLength(1);
			expect(t.sent.join('\n')).not.toMatch(/edited/);
		});

		it('hands a moved stop over, and its price when an edit adds it', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.open(0.9);
			const { update } = await commandOf('Стоп на 0.95');
			ask(t, async () => ({ ...update, price: null }));
			await t.say(11, 'Двигаю стоп повыше', { replyToId: 10 });
			ask(t, async () => update);
			await t.say(11, 'Двигаю стоп повыше, 0.95', { replyToId: 10 });
			const seen = t.updates().map(({ before, update }) => ({
				before,
				action: update.action,
				price: update.price
			}));
			expect(seen).toEqual([
				{ before: null, action: 'MOVE_STOP', price: null },
				{ before: null, action: 'MOVE_STOP', price: 0.95 }
			]);
		});

		it('mentions what it read differently', async () => {
			const t = setup();
			ask(t, async () => ({
				kind: 'signal',
				symbol: 'RIVER',
				side: 'LONG',
				entry: null,
				stop: 0.9,
				targets: [1.1, 1.2, 1.3]
			}));
			await t.say(10, SIGNAL);
			expect(t.signals()).toHaveLength(1);
			expect(t.sent.join('\n')).toMatch(/targets 1.1, 1.2, 1.3.*RIVER LONG/s);
		});

		it('names the post it could not check', async () => {
			const t = setup();
			ask(t, async () => {
				throw new Error('Overloaded');
			});
			await t.say(11, 'Стоп в бу');
			expect(t.updates()).toHaveLength(1);
			expect(t.sent.join('\n')).toMatch(/Overloaded.*BREAKEVEN.*Стоп в бу/s);
			await t.say(12, 'Часть прикрыл бы, но жду');
			expect(t.sent.at(-1)).toMatch(/Overloaded.*no command/s);
		});
	});

	describe('a restart', () => {
		it('waits for the post in work', async () => {
			const t = setup();
			let answer: (result: unknown) => void = () => undefined;
			Object.assign(t.service, {
				reader: {
					enabled: true,
					read: () => new Promise(resolve => (answer = resolve))
				}
			});
			const pause = () => new Promise(resolve => setTimeout(resolve, 5));
			const work = t.say(11, 'Стоп в бу');
			await pause();
			let stopped = false;
			const stop = t.service
				.beforeApplicationShutdown()
				.then(() => (stopped = true));
			await pause();
			expect(stopped).toBe(false);
			answer(null);
			await stop;
			expect(t.updates()).toHaveLength(1);
			await work;
		});

		it('names the posts the bot had in work when it crashed', async () => {
			const t = setup();
			const save = (messageId: bigint, text: string, age: number) =>
				t.prisma.rawMessage.create({
					data: {
						channelId: 1,
						topic: 2,
						messageId,
						text,
						receivedAt: minutesAgo(age)
					}
				});
			await t.service.onApplicationBootstrap();
			await t.say(10, 'Доброе утро');
			await save(11n, 'Закрываю', 1);
			await save(12n, 'Пришёл уже после запуска', -1);
			await t.service.onApplicationBootstrap();
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/stopped.*by hand.*Закрываю/s);
			await t.service.onApplicationBootstrap();
			expect(t.sent).toHaveLength(1);
		});

		it('does not name old posts on the very first start', async () => {
			const t = setup();
			await t.prisma.rawMessage.create({
				data: {
					channelId: 1,
					messageId: 9n,
					text: 'Закрываю',
					receivedAt: minutesAgo(5)
				}
			});
			await t.service.onApplicationBootstrap();
			expect(t.sent).toEqual([]);
		});

		it('reports a signal that was not opened because of it', async () => {
			const t = setup();
			await t.say(10, SIGNAL);
			await t.say(20, SIGNAL);
			await t.open(0.9);
			await t.service.onApplicationBootstrap();
			expect(t.prisma.signal.rows.map(row => row.status)).toEqual([
				'OPENED',
				'FAILED'
			]);
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toMatch(/RIVER.*restarted/s);
		});
	});
});
