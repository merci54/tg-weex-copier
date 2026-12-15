import { money } from '../telegram/bot.format';

export function esc(text: string) {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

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

export function bar(part: number, whole: number, size = 10) {
	const filled = Math.min(size, Math.max(0, Math.round((part / whole) * size)));
	return '▰'.repeat(filled) + '▱'.repeat(size - filled);
}

export function table(rows: (string | number)[][]) {
	const widths: number[] = [];
	for (const row of rows) {
		row.forEach((cell, index) => {
			widths[index] = Math.max(widths[index] ?? 0, String(cell).length);
		});
	}
	const lines = rows.map(row =>
		row
			.map((cell, index) =>
				index === row.length - 1
					? String(cell)
					: String(cell).padEnd(widths[index]!)
			)
			.join('  ')
			.trimEnd()
	);
	return `<pre>${esc(lines.join('\n'))}</pre>`;
}

function header(icon: string, title: string, side: string, symbol: string) {
	return `${icon} <b>${esc(title)} · ${esc(side)} ${esc(symbol)}</b>`;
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
	manual?: boolean;
}

export function openMessage(info: OpenInfo) {
	const notional = Number(info.qty) * info.entry;
	const title = info.manual
		? header('✋', 'OPEN BY HAND', info.side, info.symbol)
		: header('🟢', 'OPEN', info.side, info.symbol);
	return [
		`${title}  x${info.leverage}`,
		table([
			['Entry', info.market ? `market ~${info.entry}` : `limit ${info.entry}`],
			['Stop', info.stop, stopDistance(info.entry, info.stop)],
			['Size', info.qty, `≈ ${money(notional).replace('+', '')}`],
			['Margin', money(info.margin).replace('+', '')],
			['Risk', money(info.riskUsd).replace('+', ''), '1R'],
			...info.targets.map((target, index) => [
				`TP${index + 1}`,
				target,
				`${rr(info.entry, info.stop, target).toFixed(1)}R`
			])
		]),
		info.manual
			? 'WEEX does not allow this coin over the API, the bot does not track it. Open it yourself with these numbers'
			: ''
	]
		.filter(Boolean)
		.join('\n');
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
	return [
		header('✅', 'FILLED', info.side, info.symbol),
		table([
			['Entry', info.entry],
			['Size', info.qty],
			['Stop', info.stop, stopDistance(info.entry, info.stop)],
			...info.takes.map((take, index) => [
				`TP${index + 1}`,
				take.price,
				`${rr(info.entry, info.stop, take.price).toFixed(1)}R`,
				take.qty
			])
		]),
		...(info.takes.length ? [] : ['⚠️ no takes placed'])
	].join('\n');
}

export interface PartInfo {
	side: string;
	symbol: string;
	closed: number;
	total: number;
	left: number;
	price: number;
	partPnl: number;
	realized: number;
	riskUsd: number;
	exact?: boolean;
	note?: string;
}

export function partMessage(info: PartInfo) {
	const icon = info.partPnl >= 0 ? '🎯' : '🔻';
	return [
		header(icon, 'PARTIAL', info.side, info.symbol),
		table([
			[
				'Closed',
				`${info.closed} of ${info.total}`,
				`${share(info.closed, info.total)}%`
			],
			['Price', info.exact ? info.price : `~${info.price}`],
			['Part', money(info.partPnl), `${signed(info.partPnl / info.riskUsd)}R`],
			[
				'Total',
				money(info.realized),
				`${signed(info.realized / info.riskUsd)}R`
			],
			['Left', info.left, `${share(info.left, info.total)}%`]
		]),
		`${bar(info.left, info.total)} ${share(info.left, info.total)}% still open`,
		...(info.note ? [`🛡 ${esc(info.note)}`] : [])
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
	exact?: boolean;
}

export function closeMessage(info: CloseInfo) {
	const icon = info.total >= 0 ? '💰' : '🩸';
	return [
		`${header(icon, 'CLOSED', info.side, info.symbol)}  whole position`,
		table([
			['Result', money(info.total), `${signed(info.total / info.riskUsd)}R`],
			['Entry', info.entry],
			['Exit', info.exact ? info.exit : `~${info.exit}`],
			...(info.heldMs === null ? [] : [['Held', duration(info.heldMs)]])
		])
	].join('\n');
}
