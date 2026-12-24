import { money } from '../telegram/bot.format';

const dollars = (value: number) => money(value).replace('+', '');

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
	note?: string;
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
			['Size', info.qty, `≈ ${dollars(notional)}`],
			['Margin', dollars(info.margin)],
			['Risk', dollars(info.riskUsd), '1R'],
			...info.targets.map((target, index) => [
				`TP${index + 1}`,
				target,
				`${rr(info.entry, info.stop, target).toFixed(1)}R`
			])
		]),
		info.manual
			? 'WEEX does not allow this coin over the API, the bot does not track it. Open it yourself with these numbers'
			: '',
		info.note ? `⚠️ ${esc(info.note)}` : ''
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
	/** What the whole trade makes if the stop fires now, with fees */
	atStop: number;
	takes: { qty: string; price: number }[];
}

export function fillMessage(info: FillInfo) {
	return [
		header('✅', 'FILLED', info.side, info.symbol),
		table([
			['Entry', info.entry],
			['Size', info.qty],
			[
				'Stop',
				info.stop,
				stopDistance(info.entry, info.stop),
				money(info.atStop)
			],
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
	/** How many orders closed it, the exit is their average price */
	parts?: number;
}

export function closeMessage(info: CloseInfo) {
	const icon = info.total >= 0 ? '💰' : '🩸';
	const about = info.exact ? '' : '~';
	const exit = [`${about}${info.exit}`];
	if (info.parts && info.parts > 1) exit.push('average');
	return [
		`${header(icon, 'CLOSED', info.side, info.symbol)}  whole position`,
		table([
			[
				'Result',
				`${about}${money(info.total)}`,
				`${signed(info.total / info.riskUsd)}R`
			],
			['Entry', info.entry],
			['Exit', ...exit],
			...(info.heldMs === null ? [] : [['Held', duration(info.heldMs)]])
		])
	].join('\n');
}

/** The author advises 1-3% of the account per trade */
const MUCH_RISK = 0.1;

interface Trade {
	side: string;
	symbol: string;
}

export function startMessage(info: {
	dryRun: boolean;
	paused: boolean;
	risk: {
		riskPerTradeUsd: number;
		riskPerTradePct: number;
		riskByTopic: Map<number, number>;
	};
	open: Trade[];
	/** Trades of the other mode, paper or live */
	unwatched: Trade[];
	balance: number | null;
	problems: string[];
}) {
	const { riskPerTradeUsd, riskPerTradePct, riskByTopic } = info.risk;
	const balance = info.balance ?? 0;
	const most = Math.max(
		riskPerTradePct ? (balance * riskPerTradePct) / 100 : riskPerTradeUsd,
		...riskByTopic.values()
	);
	const names = (trades: Trade[]) =>
		trades.map(item => `${item.side} ${item.symbol}`).join(', ');
	const risk = [
		riskPerTradePct
			? `${riskPerTradePct}% of the balance`
			: `$${riskPerTradeUsd}`,
		...[...riskByTopic].map(([topic, usd]) => `in topic ${topic} $${usd}`)
	];
	return [
		`🔄 Bot started${info.dryRun ? '' : ', LIVE trading'}`,
		info.balance !== null && `💰 Balance: ${dollars(info.balance)}`,
		`💵 Risk per trade: ${risk.join(', ')}`,
		info.open.length && `📈 Open trades: ${names(info.open)}`,
		info.paused && '⏸ New trades are paused, /resume turns them on',
		balance > 0 &&
			most > balance * MUCH_RISK &&
			`⚠️ One trade can lose ${dollars(most)}, that is ${Math.round((most / balance) * 100)}% of the balance`,
		info.unwatched.length &&
			`⚠️ Not watched, opened in ${info.dryRun ? 'live' : 'paper'} mode: ${names(info.unwatched)}`,
		...info.problems.map(problem => `⚠️ ${problem}`)
	]
		.filter(Boolean)
		.join('\n');
}
