import {
	column,
	dollars,
	esc,
	inR,
	isEven,
	ladder,
	type Money,
	name,
	type Step,
	usd
} from '../common/look';
import type { ChannelStats, Summary } from '../trading/stats';

function percent(value: number) {
	return `${Math.round(value * 100)}%`;
}

type Period = [icon: string, title: string, summary: Summary];

function formatPeriod([icon, title, summary]: Period) {
	if (!summary.closed) return `${icon} <b>${title}</b> · сделок нет`;
	const { wins, losses, winRate, pnl, avgR, best, worst } = summary;
	return [
		`${icon} <b>${title}</b> · <b>${usd(pnl)}</b>`,
		`✅ ${wins} · ❌ ${losses} · винрейт ${percent(winRate)}`,
		`В среднем ${inR(avgR, 1)} на сделку`,
		`Лучшая ${usd(best)}, худшая ${usd(worst)}`
	].join('\n');
}

function formatChannel(rows: ChannelStats[]) {
	return [
		`📡 <b>${esc(rows[0]!.title)}</b>`,
		column(
			rows.map(row => [
				!row.closed ? '▫️' : row.pnl_usd > 0 ? '✅' : '❌',
				usd(row.pnl_usd),
				`${row.topic ? `ветка ${row.topic}` : 'без ветки'} · сигналов ${row.signals}, закрыто ${row.closed}${row.closed ? `, винрейт ${percent(row.winRate)}` : ''}`
			])
		)
	].join('\n');
}

export function formatStats(periods: Period[], rows: ChannelStats[]) {
	const channels = new Map<number, ChannelStats[]>();
	for (const row of rows) {
		channels.set(row.id, [...(channels.get(row.id) ?? []), row]);
	}
	return [
		...periods.map(formatPeriod),
		...[...channels.values()].map(formatChannel)
	].join('\n\n');
}

export interface OpenItem {
	symbol: string;
	side: string;
	status: string;
	leverage: number;
	entry: number | null;
	stop: number;
	/** What is left makes this at the stop, with fees */
	stopUsd: number;
	qty: number;
	remainingQty: number;
	riskUsd: number;
	price: number | null;
	/** Result of the parts closed so far */
	realizedUsd: number;
	takes: Money[];
}

export function unrealized(
	item: Pick<OpenItem, 'entry' | 'price' | 'status' | 'side' | 'remainingQty'>
) {
	if (item.entry === null || item.price === null || item.status === 'PENDING')
		return null;
	const direction = item.side === 'LONG' ? 1 : -1;
	return (item.price - item.entry) * item.remainingQty * direction;
}

const ICONS: Record<string, string> = {
	PENDING: '⏳',
	OPEN: '🟢',
	TP1_HIT: '🎯'
};

function formatTrade(item: OpenItem) {
	const pnl = unrealized(item);
	const left = item.qty > 0 ? item.remainingQty / item.qty : 1;
	const even = isEven(item.stopUsd, item.riskUsd);
	const steps: Step[] = [
		...item.takes.map(take => ({
			icon: '🎯',
			price: take.price,
			text: usd(take.usd)
		})),
		{
			icon: even || item.stopUsd > 0 ? '🛡' : '🛑',
			price: item.stop,
			text: even ? 'стоп, безубыток' : `стоп, ${usd(item.stopUsd)}`
		}
	];
	if (item.entry !== null) {
		steps.push({ icon: '🔵', price: item.entry, text: 'вход' });
	}
	if (item.price !== null) {
		steps.push({
			icon: '📍',
			price: item.price,
			text: pnl === null ? '<b>сейчас</b>' : `<b>сейчас, ${usd(pnl)}</b>`
		});
	}
	return [
		`${ICONS[item.status] ?? '▫️'} ${name(item.side, item.symbol)} · x${item.leverage}${item.status === 'PENDING' ? ' · ждёт вход' : left < 1 ? ` · осталось ${percent(left)}` : ''}`,
		ladder(steps),
		...(item.price === null ? ['⚠️ текущая цена не прочитана'] : []),
		...(item.realizedUsd
			? [
					`Уже взято <b>${usd(item.realizedUsd)}</b> · ${inR(item.realizedUsd, item.riskUsd)}`
				]
			: [])
	].join('\n');
}

export function formatOpen(items: OpenItem[]) {
	if (!items.length) return '📈 Открытых сделок нет';
	const results = items.map(unrealized).filter(pnl => pnl !== null);
	const total = results.reduce((sum, pnl) => sum + pnl, 0);
	return [
		`📈 <b>Открыто: ${items.length}</b>${results.length ? ` · сейчас <b>${usd(total)}</b>` : ''}`,
		...items.map(formatTrade)
	].join('\n\n');
}

/** The zone from TZ, or the one of the server */
export const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function localTime(date: Date) {
	return date.toLocaleString('ru-RU', {
		day: '2-digit',
		month: '2-digit',
		hour: '2-digit',
		minute: '2-digit'
	});
}

export interface ClosedItem {
	symbol: string;
	side: string;
	pnl: number;
	r: number;
	closedAt: Date | null;
}

export function formatLast(items: ClosedItem[]) {
	if (!items.length) return '📜 Закрытых сделок пока нет';
	return [
		'📜 <b>Последние сделки</b>',
		column(
			items.map(item => [
				item.pnl > 0 ? '✅' : '❌',
				usd(item.pnl),
				`${name(item.side, item.symbol)} · ${inR(item.r, 1)}${item.closedAt ? ` · ${localTime(item.closedAt)}` : ''}`
			])
		),
		`<i>Время: ${timeZone()}</i>`
	].join('\n\n');
}

export interface StatusInfo {
	dryRun: boolean;
	paused: boolean;
	telegram: boolean;
	problems?: string[];
	balance: { total: number; available: number } | null;
	open: number;
	maxOpen: number;
	riskUsd: number;
	riskPct: number;
	riskByTopic?: [number, number][];
	lossToday: number;
	lossLimit: number;
	maxLeverage: number;
}

type Row = [string, string, string];

export function formatStatus(info: StatusInfo) {
	const { balance, riskPct } = info;
	const rows: Row[] = [
		['💰', balance ? dollars(balance.total) : '—', 'баланс'],
		...(balance ? [['🔓', dollars(balance.available), 'свободно'] as Row] : []),
		['📈', `${info.open} из ${info.maxOpen}`, 'сделок открыто'],
		[
			'📉',
			`$${info.lossToday.toFixed(2)}`,
			`убыток за сегодня, лимит $${info.lossLimit}`
		],
		[
			'🎲',
			riskPct > 0 ? `${riskPct}%` : `$${info.riskUsd}`,
			`риск на сделку${riskPct > 0 ? ', от баланса' : ''}`
		],
		...(info.riskByTopic ?? []).map(([topic, risk]): Row => [
			'🎲',
			`$${risk}`,
			`риск в ветке ${topic}`
		]),
		['⚡', `x${info.maxLeverage}`, 'плечо не выше']
	];
	const lines = column(rows).split('\n');
	const settings = rows.findIndex(([icon]) => icon === '🎲');
	return [
		`${info.paused ? '⏸ <b>Бот на паузе</b>' : '▶️ <b>Бот торгует</b>'} · ${info.dryRun ? 'бумажные сделки' : 'реальные деньги'}`,
		lines.slice(0, settings).join('\n'),
		lines.slice(settings).join('\n'),
		[
			info.telegram ? '✅ Telegram подключён' : '❌ Telegram не подключён',
			...(info.problems ?? []).map(problem => `⚠️ ${esc(problem)}`)
		].join('\n')
	].join('\n\n');
}
