import Decimal from 'decimal.js';

Decimal.set({ toExpNeg: -30, toExpPos: 30 });

export type Num = number | string | Decimal;

const MAINTENANCE_MARGIN = new Decimal('0.005');
const LIQUIDATION_BUFFER = new Decimal('1.5');
const MARGIN_RESERVE = new Decimal('0.9');

export function stepFromPrecision(precision: number) {
	return new Decimal(10).pow(-precision);
}

export function roundDown(value: Num, step: Num) {
	const s = new Decimal(step);
	return new Decimal(value).div(s).floor().mul(s);
}

export function roundPrice(value: Num, precision: number) {
	return new Decimal(value).toDecimalPlaces(
		Math.max(0, precision),
		Decimal.ROUND_HALF_UP
	);
}

export function formatQty(value: Num, precision: number) {
	return new Decimal(value).toFixed(Math.max(0, precision), Decimal.ROUND_DOWN);
}

export interface SizeInput {
	entry: Num;
	stop: Num;
	riskUsd: Num;
	feeRate: Num;
	qtyStep: Num;
	minQty: Num;
}

export function positionSize(input: SizeInput) {
	const entry = new Decimal(input.entry);
	const stop = new Decimal(input.stop);
	const fee = new Decimal(input.feeRate);
	const lossPerUnit = entry
		.minus(stop)
		.abs()
		.plus(entry.mul(fee))
		.plus(stop.mul(fee));
	if (lossPerUnit.lte(0)) throw new Error('Stop equals entry');
	const qty = roundDown(
		new Decimal(input.riskUsd).div(lossPerUnit),
		input.qtyStep
	);
	if (qty.lt(input.minQty)) {
		return { qty: new Decimal(0), lossAtStop: new Decimal(0), tooSmall: true };
	}
	return { qty, lossAtStop: qty.mul(lossPerUnit), tooSmall: false };
}

export interface LeverageInput {
	entry: Num;
	stop: Num;
	qty: Num;
	availableUsd: Num;
	maxMarginShare: Num;
	maxLeverage: number;
	freeSlots?: number;
}

export function marginBudget(
	availableUsd: Num,
	maxMarginShare: Num,
	freeSlots = 1
) {
	const available = new Decimal(availableUsd);
	const perSlot = available.mul(MARGIN_RESERVE).div(Math.max(1, freeSlots));
	return Decimal.min(available.mul(maxMarginShare), perSlot);
}

export function maxSafeLeverage(entry: Num, stop: Num) {
	const stopPct = new Decimal(entry).minus(stop).abs().div(entry);
	return Math.floor(
		new Decimal(1)
			.div(stopPct.mul(LIQUIDATION_BUFFER).plus(MAINTENANCE_MARGIN))
			.toNumber()
	);
}

export function chooseLeverage(input: LeverageInput) {
	const notional = new Decimal(input.qty).mul(input.entry);
	const budget = marginBudget(
		input.availableUsd,
		input.maxMarginShare,
		input.freeSlots
	);
	const limit = Math.min(
		input.maxLeverage,
		maxSafeLeverage(input.entry, input.stop)
	);
	if (budget.lte(0) || limit < 1) {
		return {
			ok: false as const,
			reason: 'Not enough money or stop too wide for any leverage'
		};
	}
	const needed = Math.max(1, Math.ceil(notional.div(budget).toNumber()));
	if (needed > limit) {
		return {
			ok: false as const,
			reason: `Not enough money: needs x${needed}, safe max is x${limit}`
		};
	}
	return { ok: true as const, leverage: needed, margin: notional.div(needed) };
}

const DEFAULT_SPLITS: Record<number, number[]> = {
	1: [100],
	2: [50, 50],
	3: [40, 30, 30],
	4: [40, 30, 20, 10]
};

export function takeSplit(targets: number, custom?: number[] | null) {
	if (custom && custom.length === targets) return custom;
	if (DEFAULT_SPLITS[targets]) return DEFAULT_SPLITS[targets]!;
	const head = [40, 30, 20];
	const rest = 10 / (targets - 3);
	return [...head, ...Array.from({ length: targets - 3 }, () => rest)];
}

export function splitQty(qty: Num, percents: number[], step: Num, minQty: Num) {
	const total = new Decimal(qty);
	const parts = percents.map(pct => roundDown(total.mul(pct).div(100), step));
	const used = parts
		.slice(0, -1)
		.reduce((sum, part) => sum.plus(part), new Decimal(0));
	parts[parts.length - 1] = total.minus(used);
	const merged: Decimal[] = [];
	for (const part of parts) {
		if (part.lt(minQty) && merged.length) {
			merged[merged.length - 1] = merged[merged.length - 1]!.plus(part);
		} else {
			merged.push(part);
		}
	}
	if (merged.length > 1 && merged[0]!.lt(minQty)) {
		merged[1] = merged[1]!.plus(merged[0]!);
		merged.shift();
	}
	return merged;
}

export function percentQty(
	initial: Num,
	remaining: Num,
	percent: number,
	ofInitial: boolean
) {
	const base = new Decimal(ofInitial ? initial : remaining);
	return Decimal.min(base.mul(percent).div(100), remaining);
}

export function pnl(side: 'LONG' | 'SHORT', entry: Num, exit: Num, qty: Num) {
	const diff = new Decimal(exit).minus(entry);
	return (side === 'LONG' ? diff : diff.neg()).mul(qty);
}

export function netPnl(
	side: 'LONG' | 'SHORT',
	entry: Num,
	exit: Num,
	qty: Num,
	feeRate: Num
) {
	const fees = new Decimal(entry).plus(exit).mul(qty).mul(feeRate);
	return pnl(side, entry, exit, qty).minus(fees);
}

export function roundStop(
	side: 'LONG' | 'SHORT',
	value: Num,
	precision: number
) {
	return new Decimal(value).toDecimalPlaces(
		Math.max(0, precision),
		side === 'LONG' ? Decimal.ROUND_DOWN : Decimal.ROUND_UP
	);
}

export function breakevenPrice(
	side: 'LONG' | 'SHORT',
	entry: Num,
	feeRate: Num
) {
	const buffer = new Decimal(feeRate).mul(2);
	const e = new Decimal(entry);
	return side === 'LONG'
		? e.mul(buffer.plus(1))
		: e.mul(new Decimal(1).minus(buffer));
}

export function parseTopicRisk(raw: string) {
	const map = new Map<number, number>();
	for (const part of raw.split(',')) {
		const item = part.trim();
		if (!item) continue;
		const match = /^(\d+)\s*:\s*(\d+(?:\.\d+)?)$/.exec(item);
		if (!match) return null;
		map.set(Number(match[1]), Number(match[2]));
	}
	return map;
}

export function riskAmount(input: {
	pct: number;
	usd: number;
	balance: number;
	topicUsd?: number;
}) {
	if (input.topicUsd !== undefined) return input.topicUsd;
	if (input.pct > 0) {
		return new Decimal(input.balance)
			.mul(input.pct)
			.div(100)
			.toDecimalPlaces(2, Decimal.ROUND_DOWN)
			.toNumber();
	}
	return input.usd;
}

export interface FillLike {
	side: string;
	positionSide: string;
	price: number;
	qty: number;
	commission: number;
	time?: number;
}

export function settleFromFills(
	side: 'LONG' | 'SHORT',
	fills: FillLike[],
	qty: Num,
	closed: Num = qty
) {
	const openSide = side === 'LONG' ? 'BUY' : 'SELL';
	const mine = fills.filter(
		fill => !fill.positionSide || fill.positionSide === side
	);
	const sum = (list: FillLike[], pick: (fill: FillLike) => Num) =>
		list.reduce((total, fill) => total.plus(pick(fill)), new Decimal(0));
	const vwap = (list: FillLike[], size: Decimal) =>
		sum(list, fill => new Decimal(fill.price).mul(fill.qty)).div(size);
	const opens = mine.filter(fill => fill.side === openSide);
	const closes = mine.filter(fill => fill.side !== openSide);
	const openQty = sum(opens, fill => fill.qty);
	const closeQty = sum(closes, fill => fill.qty);
	const near = (a: Decimal, want: Decimal) =>
		a.minus(want).abs().lte(want.mul(0.01));
	const want = new Decimal(qty);
	const shut = new Decimal(closed);
	if (want.lte(0) || shut.lte(0)) return null;
	if (!near(openQty, want) || !near(closeQty, shut)) return null;
	const entry = vwap(opens, openQty);
	const exit = vwap(closes, closeQty);
	const fees = sum(closes, fill => fill.commission).plus(
		sum(opens, fill => fill.commission).mul(closeQty.div(openQty))
	);
	const gross = pnl(side, entry, exit, closeQty);
	return { entry, exit, total: gross.minus(fees), fees };
}

export function lastExit(side: 'LONG' | 'SHORT', fills: FillLike[], size: Num) {
	const openSide = side === 'LONG' ? 'BUY' : 'SELL';
	const closes = fills
		.filter(fill => !fill.positionSide || fill.positionSide === side)
		.filter(fill => fill.side !== openSide)
		.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
	let left = new Decimal(size);
	let notional = new Decimal(0);
	let taken = new Decimal(0);
	for (const fill of closes) {
		if (left.lte(0)) break;
		const part = Decimal.min(left, fill.qty);
		notional = notional.plus(part.mul(fill.price));
		taken = taken.plus(part);
		left = left.minus(part);
	}
	return taken.gt(0) ? notional.div(taken) : null;
}

export interface TakeOrder {
	id: number;
	exchangeOrderId: string | null;
	price: Num | null;
	qty: Num;
	canceled: boolean;
}

export function takesLeft(orders: TakeOrder[], filled: Num) {
	const prices: string[] = [];
	const numbered = orders.map(order => {
		const price = new Decimal(order.price ?? 0).toString();
		if (!prices.includes(price)) prices.push(price);
		return { ...order, index: prices.indexOf(price) };
	});
	numbered.sort((a, b) => a.index - b.index || a.id - b.id);
	let covered = new Decimal(filled);
	return numbered.map(order => {
		const qty = new Decimal(order.qty);
		const done = !order.canceled && covered.gte(qty.mul(0.99));
		covered = Decimal.max(covered.minus(qty), 0);
		return { ...order, done };
	});
}

export type Take = ReturnType<typeof takesLeft>[number];

export function cutTakes(
	takes: Take[],
	firstId: number | null,
	rest: Num,
	minQty: Num
) {
	const open = takes.filter(take => !take.done && !take.canceled);
	const ordered = [
		...open.filter(take => take.id === firstId),
		...open.filter(take => take.id !== firstId)
	];
	let excess = open
		.reduce((sum, take) => sum.plus(take.qty), new Decimal(0))
		.minus(rest);
	const cuts: (Take & { left: Decimal })[] = [];
	for (const take of ordered) {
		if (excess.lte(0)) break;
		const left = Decimal.max(new Decimal(take.qty).minus(excess), 0);
		excess = excess.minus(take.qty);
		cuts.push({ ...take, left: left.lt(minQty) ? new Decimal(0) : left });
	}
	return cuts;
}
