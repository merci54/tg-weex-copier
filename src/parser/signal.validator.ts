import { ParsedSignal, Side } from './signal.types';

const isFar = (side: Side, entry: number, target: number) =>
	side === 'LONG' ? target > entry * 5 : target < entry * 0.05;

/** A far last target is a typo or a dream, the trade is good without it */
export function splitTargets(signal: ParsedSignal, price: number) {
	const entry = signal.entry ?? price;
	const far = signal.targets.map(target => isFar(signal.side, entry, target));
	const keep = (target: number, index: number) => far[0] || !far[index];
	return {
		near: signal.targets.filter(keep),
		far: signal.targets.filter((target, index) => !keep(target, index))
	};
}

export function validateSignal(
	signal: ParsedSignal,
	price: number,
	maxStopDistancePct: number
): string | null {
	const entry = signal.entry ?? price;
	const isLong = signal.side === 'LONG';

	if (entry <= 0 || signal.stop <= 0) return 'non-positive price';
	if (isLong ? signal.stop >= entry : signal.stop <= entry) {
		return `stop ${signal.stop} is on the wrong side of entry ${entry}`;
	}
	const wrongTarget = signal.targets.find(target =>
		isLong ? target <= entry : target >= entry
	);
	if (wrongTarget !== undefined) {
		return `target ${wrongTarget} is on the wrong side of entry ${entry}`;
	}
	const farTarget = signal.targets.find(target =>
		isFar(signal.side, entry, target)
	);
	if (farTarget !== undefined) {
		return `target ${farTarget} is too far from entry ${entry}`;
	}
	const distancePct = (Math.abs(entry - signal.stop) / entry) * 100;
	if (distancePct > maxStopDistancePct) {
		return `stop distance ${distancePct.toFixed(2)}% is above ${maxStopDistancePct}%`;
	}
	const pricePct = (Math.abs(price - entry) / entry) * 100;
	if (pricePct > 20) {
		return `market price ${price} is too far from entry ${entry}`;
	}
	if (isLong ? price <= signal.stop : price >= signal.stop) {
		return `market price ${price} is already past the stop ${signal.stop}`;
	}
	return null;
}
