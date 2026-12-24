import Decimal from 'decimal.js';
import { money } from '../telegram/bot.format';

const dollars = (value: number) => money(value).replace('+', '');

export function esc(text: string) {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

const NBSP = '\u00a0';

function usd(value: number) {
	return money(Math.round(value * 100) / 100);
}

/** 0.33R, 1.4R, −0.99R */
function inR(value: number, riskUsd: number) {
	return `${String(Number((value / riskUsd).toFixed(2))).replace('-', '−')}R`;
}

function coin(symbol: string) {
	return symbol.replace(/USDT$/, '');
}

function plainPrice(price: number) {
	return new Decimal(price).toFixed();
}

function nicePrice(price: number) {
	const [whole, rest] = plainPrice(price).split('.');
	const grouped = whole!.replace(/\B(?=(\d{3})+$)/g, NBSP);
	return rest ? `${grouped}.${rest}` : grouped;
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

function name(side: string, symbol: string) {
	return `<b>${esc(side)} ${esc(coin(symbol))}</b>`;
}

/** What the trade earns or loses when it sells a part at this price */
export interface Money {
	price: number;
	usd: number;
}

interface Step {
	icon: string;
	price: number;
	text: string;
	about?: boolean;
}

/** Prices from the highest to the lowest, as on a chart */
function ladder(steps: Step[], toCopy = false) {
	const show = toCopy ? plainPrice : nicePrice;
	const rows = steps
		.toSorted((a, b) => b.price - a.price)
		.map(step => ({
			...step,
			cell: `${step.about ? '~' : ''}${show(step.price)}`
		}));
	const width = toCopy ? 0 : Math.max(...rows.map(row => row.cell.length));
	return rows
		.map(
			({ icon, cell, text }) =>
				`${icon} <code>${cell.padEnd(width, NBSP)}</code>  ${text}`
		)
		.join('\n');
}

const target = (take: Money): Step => ({
	icon: '🎯',
	price: take.price,
	text: usd(take.usd)
});

const entryStep = (price: number, text = 'entry'): Step => ({
	icon: '🔵',
	price,
	text
});

function allTargets(takes: Money[], riskUsd: number) {
	if (!takes.length) return '⚠️ no takes placed';
	const total = takes.reduce((sum, take) => sum + take.usd, 0);
	const label =
		takes.length === 1
			? 'At the target'
			: takes.length === 2
				? 'Both targets'
				: `All ${takes.length} targets`;
	return `${label} <b>${usd(total)}</b> · ${inR(total, riskUsd)}`;
}

/** Fees alone, not a real loss */
const isEven = (value: number, riskUsd: number) =>
	Math.abs(value) < riskUsd * 0.05;

export interface OpenInfo {
	side: string;
	symbol: string;
	leverage: number;
	market: boolean;
	entry: number;
	stop: number;
	/** What the trade makes at the stop, with fees */
	atStop: number;
	qty: string;
	riskUsd: number;
	margin: number;
	takes: Money[];
	manual?: boolean;
	note?: string;
}

export function openMessage(info: OpenInfo) {
	const { side, symbol, entry, riskUsd } = info;
	const title = `${name(side, symbol)} · x${info.leverage}`;
	const size = `Size ${info.qty} · margin ${dollars(info.margin)} · risk ${dollars(riskUsd)}`;
	const note = info.note ? [`⚠️ ${esc(info.note)}`] : [];
	if (info.market && !info.manual) {
		return [
			`⏳ ${title}`,
			`${side === 'SHORT' ? 'Selling' : 'Buying'} at market, about ${nicePrice(entry)}`,
			size,
			...note
		].join('\n');
	}
	return [
		info.manual
			? `✋ ${title} · open it by hand`
			: `⏳ ${title} · waits for the entry`,
		'',
		ladder(
			[
				...info.takes.map(target),
				entryStep(entry, info.market ? 'entry, at market' : 'entry'),
				{ icon: '🛑', price: info.stop, text: usd(info.atStop) }
			],
			// These are copied into WEEX
			info.manual
		),
		'',
		allTargets(info.takes, riskUsd),
		size,
		...(info.manual
			? [
					'WEEX does not allow this coin over the API, the bot does not track it. Open it yourself with these numbers'
				]
			: []),
		...note
	].join('\n');
}

export interface FillInfo {
	side: string;
	symbol: string;
	leverage: number;
	riskUsd: number;
	entry: number;
	stop: number;
	/** What the whole trade makes if the stop fires now, with fees */
	atStop: number;
	takes: Money[];
}

export function fillMessage(info: FillInfo) {
	return [
		`🟢 ${name(info.side, info.symbol)} · x${info.leverage}`,
		'',
		ladder([
			...info.takes.map(target),
			entryStep(info.entry, '<b>entry</b>'),
			{ icon: '🛑', price: info.stop, text: usd(info.atStop) }
		]),
		'',
		allTargets(info.takes, info.riskUsd)
	].join('\n');
}

export interface PartInfo {
	side: string;
	symbol: string;
	riskUsd: number;
	entry: number;
	closed: number;
	total: number;
	price: number;
	exact?: boolean;
	partUsd: number;
	/** With the parts closed earlier */
	realized: number;
	earlier: Money[];
	stop: number;
	/** What is left makes this at the stop */
	stopUsd: number;
	takes: Money[];
	note?: string;
}

function sale({ price, usd: value }: Money, riskUsd: number): Step {
	const even = value < 0 && isEven(value, riskUsd);
	return {
		icon: value >= 0 ? '✅' : even ? '🛡' : '🛑',
		price,
		text: usd(value)
	};
}

export function partMessage(info: PartInfo) {
	const { side, riskUsd, partUsd, realized } = info;
	const percent = Math.round((info.closed / info.total) * 100);
	const verb = side === 'SHORT' ? 'closed' : 'sold';
	const even = isEven(info.stopUsd, riskUsd);
	const sum = info.earlier.length ? `<b>${usd(realized)}</b> · ` : '';
	return [
		`${partUsd >= 0 ? '🎯' : '🔻'} ${name(side, info.symbol)} · <b>${usd(partUsd)}</b>`,
		'',
		ladder([
			...info.takes.map(target),
			...info.earlier.map(item => sale(item, riskUsd)),
			{
				icon: partUsd >= 0 ? '✅' : '🔻',
				price: info.price,
				about: !info.exact,
				text: `<b>${verb} ${percent === 50 ? 'half' : `${percent}%`}</b>`
			},
			{
				icon: even || info.stopUsd > 0 ? '🛡' : '🛑',
				price: info.stop,
				text: even ? 'stop, breakeven' : `stop, ${usd(info.stopUsd)}`
			},
			entryStep(info.entry)
		]),
		'',
		`${realized >= 0 ? 'Already earned' : 'So far'} ${sum}<b>${inR(realized, riskUsd)}</b> after fees`,
		...(info.note ? [`🛡 ${esc(info.note)}`] : [])
	].join('\n');
}

export interface CloseInfo {
	side: string;
	symbol: string;
	riskUsd: number;
	entry: number;
	sales: Money[];
	total: number;
	heldMs: number | null;
	exact?: boolean;
}

export function closeMessage(info: CloseInfo) {
	const { riskUsd, total } = info;
	const about = info.exact ? '' : '~';
	const held = info.heldMs === null ? '' : ` · ${duration(info.heldMs)}`;
	return [
		`${total >= 0 ? '💰' : '🩸'} ${name(info.side, info.symbol)} · <b>${about}${usd(total)}</b>`,
		'',
		ladder([
			...info.sales.map(item => ({
				...sale(item, riskUsd),
				about: !info.exact
			})),
			entryStep(info.entry)
		]),
		'',
		`Result <b>${about}${inR(total, riskUsd)}</b> after fees${held}`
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
