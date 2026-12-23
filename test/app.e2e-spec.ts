import { INestApplication } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { MESSAGE_RECEIVED } from '../src/common/events';
import { EXCHANGE } from '../src/exchange/exchange.types';
import { PaperExchange } from '../src/exchange/paper.exchange';
import { PrismaService } from '../src/prisma/prisma.service';
import { setupApp } from '../src/setup';
import { NotifierService } from '../src/telegram/notifier.service';
import { PositionMonitor } from '../src/trading/position.monitor';

describe('App (e2e)', () => {
	let app: INestApplication;
	let prisma: PrismaService;
	let token: string;
	let price = 2000;
	const tgId = BigInt(-Date.now());

	const info = (symbol: string) => ({
		symbol,
		pricePrecision: 2,
		quantityPrecision: 3,
		minQty: 0.001,
		maxLeverage: 100,
		takerFee: 0.0008
	});

	const exchange = new PaperExchange(
		{
			symbolInfo: async symbol =>
				symbol.includes('ENJ') ? null : info(symbol),
			manualInfo: async symbol => (symbol === 'ENJUSDT' ? info(symbol) : null),
			lastPrice: async () => price
		},
		100
	);

	beforeAll(async () => {
		const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
			.overrideProvider(EXCHANGE)
			.useValue(exchange)
			.compile();
		app = setupApp(moduleRef.createNestApplication());
		await app.init();
		prisma = app.get(PrismaService);
		await prisma.setting.deleteMany({ where: { key: 'paused' } });
	});

	afterAll(async () => {
		const channel = await prisma.channel.findUnique({ where: { tgId } });
		if (channel) {
			const signals = await prisma.signal.findMany({
				where: { channelId: channel.id }
			});
			const positions = await prisma.position.findMany({
				where: { signalId: { in: signals.map(s => s.id) } }
			});
			await prisma.order.deleteMany({
				where: { positionId: { in: positions.map(p => p.id) } }
			});
			await prisma.position.deleteMany({
				where: { id: { in: positions.map(p => p.id) } }
			});
			await prisma.signal.deleteMany({ where: { channelId: channel.id } });
			await prisma.rawMessage.deleteMany({ where: { channelId: channel.id } });
			await prisma.channel.delete({ where: { id: channel.id } });
		}
		await app.close();
	});

	it('GET /health is public', () => {
		return request(app.getHttpServer()).get('/health').expect(200);
	});

	it('GET /signals without token is 401', () => {
		return request(app.getHttpServer()).get('/signals').expect(401);
	});

	it('GET /stats/channels without token is 401', () => {
		return request(app.getHttpServer()).get('/stats/channels').expect(401);
	});

	it('POST /auth/login with wrong password is 401', () => {
		return request(app.getHttpServer())
			.post('/auth/login')
			.send({ password: 'wrong' })
			.expect(401);
	});

	it('POST /auth/login gives a token', async () => {
		const response = await request(app.getHttpServer())
			.post('/auth/login')
			.send({ password: process.env.ADMIN_PASSWORD })
			.expect(200);
		token = response.body.accessToken;
		expect(token).toBeDefined();
	});

	it('GET /signals with token is 200', () => {
		return request(app.getHttpServer())
			.get('/signals?limit=5')
			.set('Authorization', `Bearer ${token}`)
			.expect(200);
	});

	it('copies a signal through the whole pipeline', async () => {
		const channel = await prisma.channel.create({
			data: { tgId, title: 'e2e channel' }
		});
		const events = app.get(EventEmitter2);
		await events.emitAsync(MESSAGE_RECEIVED, {
			channelId: channel.id,
			messageId: 1n,
			replyToId: null,
			topic: null,
			text: '#ETH LONG\nВход: по рынку\nСтоп: 1960\nЦели: 2040, 2080, 2120',
			postedAt: new Date(),
			edited: false
		});

		const signal = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id },
			include: { position: true }
		});
		expect(signal.status).toBe('OPENED');
		expect(signal.position?.status).toBe('PENDING');

		const monitor = app.get(PositionMonitor);
		await monitor.tick();
		let position = await prisma.position.findUniqueOrThrow({
			where: { signalId: signal.id },
			include: { orders: true }
		});
		expect(position.status).toBe('OPEN');
		expect(position.orders.filter(o => o.kind === 'TAKE_PROFIT')).toHaveLength(
			3
		);

		price = 2045;
		await monitor.tick();
		position = await prisma.position.findUniqueOrThrow({
			where: { signalId: signal.id },
			include: { orders: true }
		});
		expect(position.status).toBe('TP1_HIT');
		expect(Number(position.stopPrice)).toBeGreaterThan(2000);

		price = 2001;
		await monitor.tick();
		position = await prisma.position.findUniqueOrThrow({
			where: { signalId: signal.id },
			include: { orders: true }
		});
		expect(position.status).toBe('CLOSED');
		expect(Number(position.pnlUsd)).toBeGreaterThan(0);

		const stats = await request(app.getHttpServer())
			.get('/stats/channels')
			.set('Authorization', `Bearer ${token}`)
			.expect(200);
		const row = stats.body.find(
			(item: { id: number }) => item.id === channel.id
		);
		expect(row.closed).toBe(1);
	});

	it('skips a duplicate message and a bad signal', async () => {
		const channel = await prisma.channel.findUniqueOrThrow({ where: { tgId } });
		const events = app.get(EventEmitter2);
		await events.emitAsync(MESSAGE_RECEIVED, {
			channelId: channel.id,
			messageId: 2n,
			replyToId: null,
			topic: null,
			text: '#ETH SHORT\nВход: 2000\nСтоп: 1950\nЦели: 1900',
			postedAt: new Date(),
			edited: false
		});
		const bad = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id, messageId: 2n }
		});
		expect(bad.status).toBe('SKIPPED');
		expect(bad.skipReason).toMatch(/wrong side/);
	});
	it('moves the stop when the channel replies to a signal', async () => {
		const channel = await prisma.channel.findUniqueOrThrow({ where: { tgId } });
		const events = app.get(EventEmitter2);
		await events.emitAsync(MESSAGE_RECEIVED, {
			channelId: channel.id,
			messageId: 3n,
			replyToId: null,
			topic: null,
			text: '#ETH LONG\nВход: по рынку\nСтоп: 1960\nЦели: 2040, 2080',
			postedAt: new Date(),
			edited: false
		});
		await events.emitAsync(MESSAGE_RECEIVED, {
			channelId: channel.id,
			messageId: 4n,
			replyToId: 3n,
			topic: null,
			text: 'Стоп переношу на 1980',
			postedAt: new Date(),
			edited: false
		});
		const signal = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id, messageId: 3n },
			include: { position: true }
		});
		expect(Number(signal.position?.stopPrice)).toBe(1980);
	});
	it('fixes a part and moves the stop when the author says so', async () => {
		const channel = await prisma.channel.findUniqueOrThrow({ where: { tgId } });
		const events = app.get(EventEmitter2);
		const monitor = app.get(PositionMonitor);
		await monitor.tick();
		const signal = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id, messageId: 3n },
			include: { position: true }
		});
		const positionId = signal.position!.id;
		let position = await prisma.position.findUniqueOrThrow({
			where: { id: positionId }
		});
		expect(position.status).toBe('OPEN');

		price = 2010;
		await events.emitAsync(MESSAGE_RECEIVED, {
			channelId: channel.id,
			messageId: 5n,
			replyToId: 3n,
			topic: null,
			text: 'Часть фикс и стоп в бу🆗',
			postedAt: new Date(),
			edited: false
		});
		await monitor.tick();
		position = await prisma.position.findUniqueOrThrow({
			where: { id: positionId },
			include: { orders: true }
		});
		const orders = await prisma.order.findMany({
			where: { positionId },
			orderBy: { id: 'asc' }
		});
		const takes = orders.filter(order => order.kind === 'TAKE_PROFIT');
		expect(orders.some(order => order.kind === 'CLOSE')).toBe(true);
		expect(takes[0]!.status).toBe('CANCELED');
		expect(Number(position.remainingQty)).toBeLessThan(Number(position.qty));
		expect(position.status).toBe('TP1_HIT');
		expect(Number(position.stopPrice)).toBeGreaterThan(2001);
	});

	it('keeps a take on the rest when the author fixes less than the take', async () => {
		const channel = await prisma.channel.findUniqueOrThrow({ where: { tgId } });
		const events = app.get(EventEmitter2);
		const monitor = app.get(PositionMonitor);
		const send = (
			messageId: bigint,
			replyToId: bigint | null,
			text: string
		) =>
			events.emitAsync(MESSAGE_RECEIVED, {
				channelId: channel.id,
				messageId,
				replyToId,
				topic: null,
				text,
				postedAt: new Date(),
				edited: false
			});
		price = 2000;
		await send(
			30n,
			null,
			'#AVAX LONG\nВход: по рынку\nСтоп: 1960\nЦели: 2040, 2080, 2120'
		);
		await monitor.tick();
		const read = async () => {
			const signal = await prisma.signal.findFirstOrThrow({
				where: { channelId: channel.id, messageId: 30n },
				include: {
					position: {
						include: {
							orders: {
								where: { kind: 'TAKE_PROFIT' },
								orderBy: { id: 'asc' }
							}
						}
					}
				}
			});
			return signal.position!;
		};
		const before = await read();
		const total = Number(before.qty);

		price = 2010;
		await send(31n, 30n, 'Фиксирую 25% от изначального');
		await monitor.tick();
		const cut = await read();
		expect(Number(cut.remainingQty)).toBeCloseTo(total * 0.75, 2);
		const open = cut.orders.filter(order => order.status === 'NEW');
		expect(open.map(order => Number(order.price)).sort()).toEqual([
			2040, 2080, 2120
		]);
		expect(
			open.reduce((sum, order) => sum + Number(order.qty), 0)
		).toBeCloseTo(Number(cut.remainingQty), 6);

		price = 2040;
		await monitor.tick();
		expect(Number((await read()).remainingQty)).toBeCloseTo(total * 0.6, 2);

		price = 2120;
		await monitor.tick();
		const closed = await read();
		expect(closed.status).toBe('CLOSED');
		expect(
			closed.orders.map(order => [Number(order.price), order.status])
		).toEqual([
			[2040, 'CANCELED'],
			[2080, 'FILLED'],
			[2120, 'FILLED'],
			[2040, 'FILLED']
		]);
	});

	it('applies a command for all positions only inside its topic', async () => {
		const channel = await prisma.channel.findUniqueOrThrow({ where: { tgId } });
		const events = app.get(EventEmitter2);
		const send = (messageId: bigint, topic: number, text: string) =>
			events.emitAsync(MESSAGE_RECEIVED, {
				channelId: channel.id,
				messageId,
				replyToId: null,
				topic,
				text,
				postedAt: new Date(),
				edited: false
			});
		price = 2000;
		await send(10n, 2, '#SOL LONG\nВход: по рынку\nСтоп: 1960\nЦели: 2040');
		await send(11n, 110, '#BNB SHORT\nВход: по рынку\nСтоп: 2040\nЦели: 1960');
		await send(12n, 2, 'Закрываю по всем позициям');

		const status = async (messageId: bigint) =>
			(
				await prisma.signal.findFirstOrThrow({
					where: { channelId: channel.id, messageId },
					include: { position: true }
				})
			).position?.status;
		expect(await status(10n)).toBe('CLOSED');
		expect(await status(11n)).toBe('PENDING');
		const signal = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id, messageId: 11n },
			include: { position: true }
		});
		expect(signal.topic).toBe(110);
		expect(Number(signal.position?.riskUsd)).toBe(0.5);
		const other = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id, messageId: 10n },
			include: { position: true }
		});
		expect(Number(other.position?.riskUsd)).toBe(1);
	});

	it('sends a coin WEEX blocks over the API to open by hand', async () => {
		const channel = await prisma.channel.findUniqueOrThrow({ where: { tgId } });
		const events = app.get(EventEmitter2);
		const notifier = app.get(NotifierService);
		const sent: string[] = [];
		const spy = jest
			.spyOn(notifier, 'sendHtml')
			.mockImplementation(async text => {
				sent.push(text);
			});
		price = 2000;
		await events.emitAsync(MESSAGE_RECEIVED, {
			channelId: channel.id,
			messageId: 20n,
			replyToId: null,
			topic: 110,
			text: '#ENJ LONG\nВход: по рынку\nСтоп: 1960\nЦели: 2040',
			postedAt: new Date(),
			edited: false
		});
		spy.mockRestore();

		const signal = await prisma.signal.findFirstOrThrow({
			where: { channelId: channel.id, messageId: 20n },
			include: { position: true }
		});
		expect(signal.status).toBe('SKIPPED');
		expect(signal.position).toBeNull();
		const message = sent.find(text => text.includes('OPEN BY HAND'));
		expect(message).toContain('ENJUSDT');
		expect(message).toContain('LONG');
		expect(message).toMatch(/x\d+/);
	});
});
