import { ParsedSignal } from './signal.types';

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
		isLong ? target > entry * 3 : target < entry * 0.05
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
