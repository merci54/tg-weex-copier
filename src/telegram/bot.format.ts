import type { ChannelStats, Summary } from '../trading/stats';

export function money(value: number) {
	const sign = value > 0 ? '+' : value < 0 ? '−' : '';
	return `${sign}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function percent(value: number) {
	return `${Math.round(value * 100)}%`;
}

export function formatSummary(title: string, summary: Summary) {
	if (!summary.closed) return `${title}\nЗакрытых сделок нет`;
	return [
		title,
		`Сделок ${summary.closed}: ✅ ${summary.wins} / ❌ ${summary.losses}, винрейт ${percent(summary.winRate)}`,
		`PnL ${money(summary.pnl)}, в среднем ${summary.avgR.toFixed(2)}R`,
		`Лучшая ${money(summary.best)}, худшая ${money(summary.worst)}`
	].join('\n');
}

export function formatChannels(rows: ChannelStats[]) {
	if (!rows.length) return '';
	return [
		'📡 По каналам',
		...rows.map(
			row =>
				`${row.title}${row.topic ? `, ветка ${row.topic}` : ''}: сигналов ${row.signals}, пропущено ${row.skipped}, закрыто ${row.closed}, винрейт ${percent(row.winRate)}, PnL ${money(row.pnl_usd)}`
		)
	].join('\n');
}

export interface OpenItem {
	id: number;
	symbol: string;
	side: string;
	status: string;
	leverage: number;
	entry: number | null;
	stop: number;
	qty: number;
	remainingQty: number;
	riskUsd: number;
	price: number | null;
	/** Result of the parts closed so far */
	realizedUsd: number;
	openedAt: Date | null;
}

export function unrealized(item: OpenItem) {
	if (item.entry === null || item.price === null || item.status === 'PENDING')
		return null;
	const direction = item.side === 'LONG' ? 1 : -1;
	return (item.price - item.entry) * item.remainingQty * direction;
}

const STATUS: Record<string, string> = {
	PENDING: '⏳ ждёт вход',
	OPEN: '🟢 открыта',
	TP1_HIT: '🎯 первый тейк взят'
};

export function formatOpen(items: OpenItem[]) {
	if (!items.length) return '📈 Открытых сделок нет';
	const total = items.reduce((sum, item) => sum + (unrealized(item) ?? 0), 0);
	return [
		`📈 Открытые: ${items.length}, нереализованный PnL ${money(total)}`,
		...items.map(item => {
			const pnl = unrealized(item);
			const left =
				item.qty > 0 ? Math.round((item.remainingQty / item.qty) * 100) : 0;
			const taken = item.realizedUsd
				? `, зафиксировано ${money(item.realizedUsd)}`
				: '';
			return [
				'',
				`${item.side} ${item.symbol} x${item.leverage} · ${STATUS[item.status] ?? item.status}`,
				`Вход ${item.entry ?? '—'}, стоп ${item.stop}, сейчас ${item.price ?? '—'}`,
				`Риск $${item.riskUsd.toFixed(2)}, осталось ${left}%${pnl === null ? '' : `, PnL ${money(pnl)} (${(pnl / item.riskUsd).toFixed(2)}R)`}${taken}`
			].join('\n');
		})
	].join('\n');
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
		`📜 Последние сделки, время ${timeZone()}`,
		...items.map(
			item =>
				`${item.pnl > 0 ? '✅' : '❌'} ${item.side} ${item.symbol}: ${money(item.pnl)} (${item.r.toFixed(2)}R)${item.closedAt ? `, ${localTime(item.closedAt)}` : ''}`
		)
	].join('\n');
}

export interface StatusInfo {
	dryRun: boolean;
	paused: boolean;
	exchange: string;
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

export function formatStatus(info: StatusInfo) {
	return [
		'⚙️ Статус',
		`Режим: ${info.dryRun ? '🧪 бумажный' : '💰 реальный'} (${info.exchange})`,
		`Торговля: ${info.paused ? '⏸ на паузе' : '▶️ включена'}`,
		`Telegram: ${info.telegram ? 'подключён' : 'не подключён'}`,
		...(info.problems ?? []).map(problem => `⚠️ ${problem}`),
		`Баланс: ${info.balance ? `$${info.balance.total.toFixed(2)}, свободно $${info.balance.available.toFixed(2)}` : '—'}`,
		`Открыто ${info.open} из ${info.maxOpen}`,
		`Риск на сделку: ${info.riskPct > 0 ? `${info.riskPct}% баланса` : `$${info.riskUsd}`}, плечо до x${info.maxLeverage}`,
		...(info.riskByTopic ?? []).map(
			([topic, usd]) => `Риск в ветке ${topic}: $${usd}`
		),
		`Убыток сегодня $${info.lossToday.toFixed(2)} из лимита $${info.lossLimit}`
	].join('\n');
}
