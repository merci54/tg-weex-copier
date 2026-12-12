import { money } from '../telegram/bot.format';

export function rr(entry: number, stop: number, target: number) {
	const risk = Math.abs(entry - stop);
	return risk ? Math.abs(target - entry) / risk : 0;
}

function signed(value: number, digits = 2) {
	const text = value.toFixed(digits);
	return value > 0 ? `+${text}` : text;
}

function share(part: number, whole: number) {
	return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

function stopDistance(entry: number, stop: number) {
	return `${signed(((stop - entry) / entry) * 100)}%`;
}

export function duration(ms: number) {
	const minutes = Math.max(0, Math.round(ms / 60000));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	const rest = minutes % 60;
	if (days) return `${days}d ${hours}h`;
	if (hours) return `${hours}h ${rest}m`;
	return `${rest}m`;
}

function withR(targets: number[], entry: number, stop: number) {
	return targets.map(
		target => `${target} (${rr(entry, stop, target).toFixed(1)}R)`
	);
}

export interface OpenInfo {
	side: string;
	symbol: string;
	leverage: number;
	market: boolean;
	entry: number;
	stop: number;
	qty: string;
	riskUsd: number;
	margin: number;
	targets: number[];
}

export function openMessage(info: OpenInfo) {
	const notional = Number(info.qty) * info.entry;
	return [
		`🟢 OPEN ${info.side} ${info.symbol} x${info.leverage}`,
		`entry ${info.market ? `market ~${info.entry}` : `limit ${info.entry}`}, stop ${info.stop} (${stopDistance(info.entry, info.stop)})`,
		`size ${info.qty} (~$${notional.toFixed(2)}), margin $${info.margin.toFixed(2)}, risk $${info.riskUsd}`,
		`targets: ${withR(info.targets, info.entry, info.stop).join(' / ') || 'none'}`
	].join('\n');
}

export interface FillInfo {
	side: string;
	symbol: string;
	entry: number;
	qty: string;
	stop: number;
	takes: { qty: string; price: number }[];
}

export function fillMessage(info: FillInfo) {
	const takes = info.takes.map(
		take =>
			`${take.qty} @ ${take.price} (${rr(info.entry, info.stop, take.price).toFixed(1)}R)`
	);
	return [
		`✅ FILLED ${info.side} ${info.symbol} @ ${info.entry}, size ${info.qty}`,
		`stop ${info.stop} (${stopDistance(info.entry, info.stop)})`,
		`takes: ${takes.join(', ') || 'none'}`
	].join('\n');
}

export interface PartInfo {
	symbol: string;
	closed: number;
	total: number;
	left: number;
	price: number;
	partPnl: number;
	realized: number;
	riskUsd: number;
	note?: string;
}

export function partMessage(info: PartInfo) {
	const icon = info.partPnl >= 0 ? '🎯' : '🔻';
	return [
		`${icon} PARTIAL ${info.symbol}: closed ${info.closed} of ${info.total} (${share(info.closed, info.total)}%) @ ~${info.price}`,
		`this part ${money(info.partPnl)} (${signed(info.partPnl / info.riskUsd)}R), realized ${money(info.realized)} (${signed(info.realized / info.riskUsd)}R)`,
		`left ${info.left} (${share(info.left, info.total)}%)`,
		...(info.note ? [info.note] : [])
	].join('\n');
}

export interface CloseInfo {
	side: string;
	symbol: string;
	entry: number;
	exit: number;
	total: number;
	riskUsd: number;
	heldMs: number | null;
}

export function closeMessage(info: CloseInfo) {
	const icon = info.total >= 0 ? '💰' : '🩸';
	return [
		`${icon} CLOSED ${info.side} ${info.symbol}, whole position: ${money(info.total)} (${signed(info.total / info.riskUsd)}R)`,
		`entry ${info.entry} → exit ~${info.exit}${info.heldMs === null ? '' : `, held ${duration(info.heldMs)}`}`
	].join('\n');
}
