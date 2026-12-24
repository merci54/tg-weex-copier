import { desk, lazy } from './harness';

const COIN = 'RIVER';
const SYMBOL = 'RIVERUSDT';
const RUNS = Number(process.env.LIFE_RUNS ?? 60);
const FROM = Number(process.env.LIFE_FROM ?? 0);

/** The same numbers for the same seed */
function random(seed: number) {
	let state = seed * 7919 + 1;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Some calls fail, some are done but their answer is lost, some kill the bot */
function trouble(roll: () => number) {
	let on = true;
	let inside = false;
	let dead = false;
	const quietly = async (work: () => Promise<unknown>) => {
		inside = true;
		return work().finally(() => (inside = false));
	};
	const attempt = async (name: string, work: () => Promise<unknown>) => {
		if (inside) return work();
		if (dead) throw new Error('the bot is dead');
		if (!on) return work();
		const luck = roll();
		dead = luck > 0.9975;
		if (luck < 0.03) throw new Error(`${name} failed`);
		const result = await quietly(work);
		if (luck > 0.98) throw new Error(`${name} gave no answer`);
		return result;
	};
	return {
		quietly,
		stop: () => (on = false),
		revive: () => {
			const died = dead;
			dead = false;
			return died;
		},
		exchange(target: any, names: string[]) {
			for (const name of names) {
				const real = target[name].bind(target);
				target[name] = (...args: unknown[]) =>
					attempt(name, () => real(...args));
			}
		},
		database(target: any, names: string[]) {
			for (const name of names) {
				const real = target[name];
				target[name] = (...args: unknown[]) =>
					lazy(() => attempt(name, async () => real(...args)));
			}
		}
	};
}

const EXCHANGE = [
	'symbolInfo',
	'lastPrice',
	'balance',
	'setLeverage',
	'placeEntry',
	'placeTakeProfit',
	'placeStopLoss',
	'findStopLoss',
	'waitingOrders',
	'moveStop',
	'cancelOrder',
	'cancelAlgo',
	'cancelProtectOrders',
	'order',
	'findOrder',
	'fills',
	'position',
	'positions',
	'closePosition'
];
const TABLE = ['findMany', 'findFirst', 'findUnique', 'create', 'update'];

async function live(seed: number) {
	const roll = random(seed);
	const between = (from: number, to: number) => from + (to - from) * roll();
	const t = await desk();
	const byHand = t.exchange.closePosition.bind(t.exchange);
	const bad = trouble(roll);
	bad.exchange(t.exchange, EXCHANGE);
	bad.database(t.prisma, ['$transaction']);
	bad.database(t.prisma.signal, ['update']);
	bad.database(t.prisma.position, TABLE);
	bad.database(t.prisma.order, TABLE);
	let now = Date.now();
	const step = async () => {
		jest.setSystemTime((now += 5000));
		if (bad.revive()) t.restart();
		await t.tick();
	};

	let price = 1;
	let touched = false;
	t.price(COIN, price);
	const side = roll() < 0.5 ? 'LONG' : 'SHORT';
	const up = side === 'LONG' ? 1 : -1;
	const limit = roll() < 0.3;
	const entry = limit ? 1 - up * between(0.01, 0.04) : 1;
	const risk = between(0.02, 0.1);
	await t.signal({
		side,
		entry: limit ? entry : null,
		stop: entry - up * risk,
		targets: Array.from(
			{ length: Math.ceil(roll() * 4) },
			(_, index) => entry + up * risk * (index + 1)
		)
	});
	for (let turn = 0; turn < 60; turn++) {
		price *= 1 + between(-0.02, 0.02);
		t.price(COIN, price);
		const action = Math.floor(roll() * 40);
		if (action === 0) await t.update(1, { action: 'BREAKEVEN' });
		if (action === 1) await t.update(1, { partial: true });
		if (action === 2) await t.update(1, { partial: true, percent: 30 });
		if (action === 3) await t.update(1, { partial: true, take: 1 });
		if (action === 4) await t.update(1, { action: 'CANCEL_ENTRY' });
		if (action === 5 && turn > 30) await t.update(1, { action: 'CLOSE' });
		if (action === 6) {
			const stop = price - up * between(0.01, 0.05);
			await t.update(1, { action: 'MOVE_STOP', price: stop });
		}
		const held = (t.exchange as any).held.get(`${SYMBOL}:${side}`)?.size ?? 0;
		if (action === 7) for (const stop of t.stops()) stop.active = false;
		if (action === 8 && turn > 30 && held > 1) {
			const part = roll() < 0.3 ? held : Math.floor(held / 2);
			await bad.quietly(() => byHand(SYMBOL, side, String(part)));
			touched = true;
		}
		await step();
	}
	bad.stop();
	for (let turn = 0; turn < 40; turn++) await step();
	return { ...t, side, touched };
}

function problems({
	exchange,
	prisma,
	side,
	touched
}: Awaited<ReturnType<typeof live>>) {
	const paper = exchange as any;
	const found: string[] = [];
	const check = (ok: boolean, text: string) => ok || found.push(text);
	const row = prisma.position.rows[0];
	const held = paper.held.get(`${SYMBOL}:${side}`)?.size ?? 0;
	const algos = [...paper.algos.values()].filter(algo => algo.active);
	const stops = algos.filter(algo => algo.planType === 'STOP_LOSS');
	const takes = algos.filter(algo => algo.planType === 'TAKE_PROFIT');
	const waiting = [...paper.orders.values()].filter(
		order => order.status === 'NEW'
	);
	const opening = side === 'LONG' ? 'BUY' : 'SELL';
	const fills = paper.trades as any[];
	const opened = fills
		.filter(fill => fill.side === opening)
		.reduce((sum, fill) => sum + fill.qty, 0);
	const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

	if (!row) {
		check(!held && !waiting.length, `holds ${held} without a trade`);
		return found;
	}
	check(opened <= Number(row.qty) + 1e-6, `bought ${opened} of ${row.qty}`);
	const live = prisma.order.rows.filter((order: any) => order.status === 'NEW');
	// Only a stop may wait, for the price to return
	const planned = live.filter(
		(order: any) => !order.exchangeOrderId && order.kind !== 'STOP_LOSS'
	);
	check(!planned.length, `${planned.length} orders are still planned`);
	const ids = (list: any[], key: string) =>
		list.map(item => String(item[key])).sort();
	const saved = live.filter(
		(order: any) =>
			order.kind === 'TAKE_PROFIT' &&
			!fills.some(fill => fill.orderId === order.exchangeOrderId)
	);
	check(
		String(ids(saved, 'exchangeOrderId')) === String(ids(takes, 'id')),
		`takes ${ids(takes, 'id')} are saved as ${ids(saved, 'exchangeOrderId')}`
	);
	if (held) {
		check(['OPEN', 'TP1_HIT'].includes(row.status), `holds a ${row.status}`);
		check(near(Number(row.remainingQty), held), `left ${row.remainingQty}`);
		check(stops.length === 1, `${stops.length} stops`);
		check(
			stops.every(stop => near(stop.trigger, Number(row.stopPrice))),
			`stop ${stops[0]?.trigger} is saved as ${row.stopPrice}`
		);
		const total = takes.reduce((sum, take) => sum + take.qty, 0);
		// After a close by hand WEEX itself cuts a take that is too big
		check(touched || total <= held + 1e-6, `takes ${total} of ${held}`);
	} else {
		check(!['OPEN', 'TP1_HIT'].includes(row.status), `lost a ${row.status}`);
		check(!algos.length, `${algos.length} orders are left`);
		check(row.status === 'PENDING' || !waiting.length, 'a limit is left');
	}
	if (row.status === 'CLOSED') {
		const real = fills.reduce(
			(sum, fill) =>
				sum +
				fill.price * fill.qty * (fill.side === 'BUY' ? -1 : 1) -
				fill.commission,
			0
		);
		check(
			Math.abs(real - Number(row.pnlUsd)) < 0.05,
			`made ${real.toFixed(2)}, saved ${row.pnlUsd}`
		);
	}
	return found;
}

describe('the life of a trade with random trouble', () => {
	beforeAll(() => {
		jest.useFakeTimers({
			now: new Date('2026-12-24T10:00:00Z'),
			doNotFake: [
				'nextTick',
				'setImmediate',
				'clearImmediate',
				'setInterval',
				'clearInterval',
				'setTimeout',
				'clearTimeout',
				'queueMicrotask',
				'performance',
				'hrtime'
			]
		});
	});
	afterAll(() => jest.useRealTimers());

	it('always ends tidy', async () => {
		const failed: Record<string, string[]> = {};
		for (let seed = FROM; seed < FROM + RUNS; seed++) {
			const found = problems(await live(seed));
			if (found.length) failed[`run ${seed}`] = found;
		}
		expect(failed).toEqual({});
	}, 120_000);
});
