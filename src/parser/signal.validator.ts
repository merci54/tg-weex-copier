import { ParsedSignal } from './signal.types';

export function validateSignal(
	signal: ParsedSignal,
	price: number,
	maxStopDistancePct: number
): string | null {
	const entry = signal.entry ?? price;
	const isLong = signal.side === 'LONG';

	if (entry <= 0 || signal.stop <= 0) return 'цена не больше нуля';
	if (isLong ? signal.stop >= entry : signal.stop <= entry) {
		return `стоп ${signal.stop} не с той стороны от входа ${entry}`;
	}
	const wrongTarget = signal.targets.find(target =>
		isLong ? target <= entry : target >= entry
	);
	if (wrongTarget !== undefined) {
		return `тейк ${wrongTarget} не с той стороны от входа ${entry}`;
	}
	const distancePct = (Math.abs(entry - signal.stop) / entry) * 100;
	if (distancePct > maxStopDistancePct) {
		return `стоп дальше ${maxStopDistancePct}% от входа (${distancePct.toFixed(2)}%)`;
	}
	const pricePct = (Math.abs(price - entry) / entry) * 100;
	if (pricePct > 20) {
		return `рынок ${price} слишком далеко от входа ${entry}`;
	}
	if (isLong ? price <= signal.stop : price >= signal.stop) {
		return `рынок ${price} уже за стопом ${signal.stop}`;
	}
	return null;
}
