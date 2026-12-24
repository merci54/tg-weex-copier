import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TradingLock } from '../src/common/serial';
import type { SymbolInfo } from '../src/exchange/exchange.types';
import { PaperExchange } from '../src/exchange/paper.exchange';
import type { ParsedSignal, ParsedUpdate } from '../src/parser/signal.types';
import { PositionMonitor } from '../src/trading/position.monitor';
import { TradingService } from '../src/trading/trading.service';

type Row = Record<string, any>;

const same = (a: unknown, b: unknown) =>
	a instanceof Date && b instanceof Date
		? a.getTime() === b.getTime()
		: a === b || (a != null && b != null && String(a) === String(b));

function matches(row: Row, where: Row = {}): boolean {
	return Object.entries(where).every(([key, want]) => {
		if (want === undefined) return true;
		if (key === 'OR') return want.some((item: Row) => matches(row, item));
		if (key.includes('_')) return matches(row, want);
		const value = row[key];
		if (want === null || typeof want !== 'object' || want instanceof Date) {
			return want === null ? value == null : same(value, want);
		}
		if ('in' in want) return want.in.some((item: unknown) => same(value, item));
		if ('gte' in want) return value >= want.gte;
		if ('gt' in want) return value > want.gt;
		if ('lt' in want) return value != null && value < want.lt;
		if ('not' in want) return !same(value ?? null, want.not);
		return value ? matches(value, want) : false;
	});
}

/** Like a Prisma call, it does nothing until someone waits for it */
export function lazy<T>(work: () => Promise<T>) {
	let started: Promise<T> | undefined;
	const run = () => (started ??= work());
	return {
		then: (...args) => run().then(...args),
		catch: (...args) => run().catch(...args),
		finally: (...args) => run().finally(...args)
	} as Promise<T>;
}

/** The few Prisma calls the services make, over plain arrays */
export class Table {
	readonly rows: Row[] = [];
	private nextId = 1;

	constructor(
		private readonly defaults: () => Row,
		private readonly relations: (row: Row) => Row = () => ({})
	) {}

	private view(row: Row, include?: Row): Row {
		const full: Row = { ...row, ...this.relations(row) };
		const orders = include?.orders;
		if (orders?.where && Array.isArray(full.orders)) {
			full.orders = full.orders.filter((item: Row) =>
				matches(item, orders.where)
			);
		}
		return full;
	}

	private select({ where, orderBy, include, take }: Row = {}) {
		const found = this.rows.filter(row => matches(this.view(row), where));
		const [field, direction] = Object.entries(orderBy ?? { id: 'asc' })[0]!;
		found.sort((a, b) => {
			const order = a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0;
			return direction === 'desc' ? -order : order;
		});
		return found.slice(0, take).map(row => this.view(row, include));
	}

	/** Brings back the rows as they are now */
	savepoint() {
		const saved = this.rows.map(row => ({ ...row }));
		return () => void this.rows.splice(0, Infinity, ...saved);
	}

	findMany = (args?: Row) => lazy(async () => this.select(args));
	findFirst = (args?: Row) => lazy(async () => this.select(args)[0] ?? null);
	findUnique = this.findFirst;
	count = (args?: Row) => lazy(async () => this.select(args).length);

	findUniqueOrThrow = (args: Row) =>
		lazy(async () => {
			const row = this.select(args)[0];
			if (!row) throw new Error('No record was found');
			return row;
		});

	aggregate = (args: Row) =>
		lazy(async () => {
			const sum: Row = {};
			for (const field of Object.keys(args._sum)) {
				const rows = this.select(args);
				sum[field] = rows.length
					? rows.reduce((total, row) => total + Number(row[field] ?? 0), 0)
					: null;
			}
			return { _sum: sum };
		});

	create = ({ data }: Row) =>
		lazy(async () => {
			const row: Row = { ...this.defaults(), ...data, id: this.nextId++ };
			this.rows.push(row);
			return { ...row };
		});

	createMany = ({ data }: Row) =>
		lazy(async () => {
			for (const item of data) await this.create({ data: item });
			return { count: data.length };
		});

	update = ({ where, data }: Row) =>
		lazy(async () => {
			const row = this.rows.find(item => matches(this.view(item), where));
			if (!row) throw new Error('No record was found for an update');
			Object.assign(row, data);
			return { ...row };
		});

	upsert = ({ where, update, create }: Row) =>
		lazy(async () => {
			const row = this.rows.find(item => matches(item, where));
			if (!row) return this.create({ data: create });
			Object.assign(row, update);
			return { ...row };
		});

	updateMany = ({ where, data }: Row) =>
		lazy(async () => {
			const rows = this.rows.filter(item => matches(this.view(item), where));
			for (const row of rows) Object.assign(row, data);
			return { count: rows.length };
		});
}

export function fakePrisma() {
	const channel = new Table(() => ({
		title: 'test',
		takeSplit: null,
		breakevenAfterTp1: true,
		enabled: true
	}));
	const rawMessage = new Table(() => ({
		version: 1,
		topic: null,
		receivedAt: new Date()
	}));
	const setting = new Table(() => ({}));
	const signal: Table = new Table(
		() => ({ status: 'NEW', skipReason: null, topic: null, entry: null }),
		row => ({
			channel: channel.rows.find(item => item.id === row.channelId),
			position: position.rows.find(item => item.signalId === row.id) ?? null
		})
	);
	const order = new Table(() => ({
		exchangeOrderId: null,
		price: null,
		createdAt: new Date()
	}));
	const position: Table = new Table(
		() => ({
			status: 'PENDING',
			entryPrice: null,
			entryOrderId: null,
			slOrderId: null,
			pnlUsd: null,
			resultR: null,
			openedAt: null,
			closedAt: null,
			createdAt: new Date()
		}),
		row => {
			const parent = signal.rows.find(item => item.id === row.signalId);
			return {
				signal: parent && {
					...parent,
					channel: channel.rows.find(item => item.id === parent.channelId)
				},
				orders: order.rows.filter(item => item.positionId === row.id)
			};
		}
	);
	const db = { channel, rawMessage, signal, position, order, setting };
	return {
		...db,
		$transaction: async (
			work: Promise<unknown>[] | ((tx: unknown) => unknown)
		) => {
			const undo = Object.values(db).map(table => table.savepoint());
			try {
				if (!Array.isArray(work)) return await work(db);
				const results: unknown[] = [];
				for (const query of work) results.push(await query);
				return results;
			} catch (error) {
				for (const restore of undo) restore();
				throw error;
			}
		}
	};
}

export const RISK = {
	riskPerTradeUsd: 10,
	riskPerTradePct: 0,
	riskByTopic: new Map<number, number>(),
	feeRate: 0.0008,
	maxLeverage: 100,
	maxOpenPositions: 5,
	dailyLossLimitUsd: 100,
	maxMarginShare: 1,
	entryTolerancePct: 0.5,
	limitOrderTtlMin: 60,
	maxSignalAgeMin: 5,
	maxStopDistancePct: 15,
	paperBalanceUsd: 1000
};

export function skipWaits() {
	const real = global.setTimeout;
	return jest
		.spyOn(global, 'setTimeout')
		.mockImplementation(((fn: () => void) => real(fn, 0)) as never);
}

export async function desk(risk: Partial<typeof RISK> = {}) {
	const prices = new Map<string, number>();
	const info = (symbol: string): SymbolInfo => ({
		symbol,
		pricePrecision: 4,
		quantityPrecision: 1,
		minQty: 0.1,
		maxLeverage: 50,
		takerFee: 0.0008
	});
	const exchange = new PaperExchange(
		{
			symbolInfo: async symbol => (prices.has(symbol) ? info(symbol) : null),
			lastPrice: async symbol => prices.get(symbol)!
		},
		1000,
		{ stateFile: join(mkdtempSync(join(tmpdir(), 'desk-')), 'state.json') }
	);
	const prisma = fakePrisma();
	const channel = await prisma.channel.create({ data: {} });
	const sent: string[] = [];
	const push = async (text: string) => void sent.push(text);
	const alerted = new Map<string, number>();
	const notifier = {
		send: push,
		sendHtml: push,
		alert: async (key: string, text: string, everyMs = 30 * 60_000) => {
			const id = `${key}|${text}`;
			if (Date.now() - (alerted.get(id) ?? 0) < everyMs) return;
			alerted.set(id, Date.now());
			await push(text);
		},
		recovered: async (key: string, text: string) => {
			for (const id of alerted.keys()) {
				if (id.startsWith(`${key}|`)) alerted.delete(id);
			}
			await push(text);
		}
	};
	const config = {
		dryRun: false,
		positionPollMs: 5000,
		risk: { ...RISK, ...risk }
	};
	const settings = { isPaused: async () => false };
	const start = () => ({
		monitor: new PositionMonitor(
			config as never,
			prisma as never,
			exchange,
			notifier as never,
			new TradingLock()
		),
		trading: new TradingService(
			config as never,
			prisma as never,
			exchange,
			settings as never,
			notifier as never
		)
	});
	let bot = start();
	let messageId = 1;

	return {
		exchange,
		prisma,
		get monitor() {
			return bot.monitor;
		},
		get trading() {
			return bot.trading;
		},
		sent,
		channelId: channel.id as number,
		tick: () => bot.monitor.tick(),
		/** The bot forgets everything, the database and WEEX do not */
		restart: () => void (bot = start()),
		price: (coin: string, value: number) => prices.set(`${coin}USDT`, value),
		async signal(
			signal: Partial<ParsedSignal> & {
				topic?: number;
				ageMin?: number;
				completedMin?: number;
			} = {}
		) {
			const { topic = null, ageMin = 0, completedMin = 0, ...rest } = signal;
			const ago = (min: number) => new Date(Date.now() - min * 60_000);
			const parsed: ParsedSignal = {
				kind: 'signal',
				symbol: 'RIVER',
				side: 'LONG',
				entry: null,
				stop: 0.9,
				targets: [1.1, 1.2, 1.3],
				...rest
			};
			const row = await prisma.signal.create({
				data: {
					...parsed,
					kind: undefined,
					channelId: channel.id,
					topic,
					messageId: messageId++
				}
			});
			await bot.trading.onSignal({
				signalId: row.id,
				channelId: channel.id,
				topic,
				postedAt: ago(ageMin),
				completedAt: ago(completedMin),
				text: 'post of the author',
				signal: parsed
			});
			return row.id as number;
		},
		update(
			signalId: number | null,
			update: Partial<ParsedUpdate>,
			before: number | null = null
		) {
			return bot.trading.onUpdate({
				channelId: channel.id,
				messageId: BigInt(messageId++),
				replyToId: null,
				topic: null,
				signalId,
				text: 'post of the author',
				before,
				update: {
					kind: 'update',
					action: 'PARTIAL',
					symbol: null,
					price: null,
					all: false,
					partial: false,
					percent: null,
					ofInitial: false,
					take: null,
					...update
				}
			});
		},
		position: (id = 1) => prisma.position.rows.find(row => row.id === id)!,
		orders: (kind: string) =>
			prisma.order.rows.filter(row => row.kind === kind),
		stops: () =>
			[...(exchange as any).algos.values()].filter(
				(algo: any) => algo.active && algo.planType === 'STOP_LOSS'
			),
		takes: () =>
			[...(exchange as any).algos.values()]
				.filter((algo: any) => algo.active && algo.planType === 'TAKE_PROFIT')
				.map((algo: any) => [algo.trigger, algo.qty] as [number, number])
	};
}
