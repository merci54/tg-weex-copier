import Decimal from 'decimal.js';

export function money(value: number) {
	const sign = value > 0 ? '+' : value < 0 ? '−' : '';
	return `${sign}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const dollars = (value: number) => money(value).replace('+', '');

export function esc(text: string) {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

const NBSP = '\u00a0';

export function usd(value: number) {
	return money(Math.round(value * 100) / 100);
}

/** 0.33R, 1.4R, −0.99R */
export function inR(value: number, riskUsd: number) {
	return `${String(Number((value / riskUsd).toFixed(2))).replace('-', '−')}R`;
}

export function coin(symbol: string) {
	return symbol.replace(/USDT$/, '');
}

export function plainPrice(price: number) {
	return new Decimal(price).toFixed();
}

export function nicePrice(price: number) {
	const [whole, rest] = plainPrice(price).split('.');
	const grouped = whole!.replace(/\B(?=(\d{3})+$)/g, NBSP);
	return rest ? `${grouped}.${rest}` : grouped;
}

export function name(side: string, symbol: string) {
	return `<b>${esc(side)} ${esc(coin(symbol))}</b>`;
}

/** Fees alone, not a real loss */
export const isEven = (value: number, riskUsd: number) =>
	Math.abs(value) < riskUsd * 0.05;

/** Rows of an icon, a value and words, with the values in one column */
export function column(rows: [string, string, string][], pad = true) {
	const width = pad ? Math.max(...rows.map(([, cell]) => cell.length)) : 0;
	return rows
		.map(
			([icon, cell, text]) =>
				`${icon} <code>${esc(cell.padEnd(width, NBSP))}</code>  ${text}`
		)
		.join('\n');
}

/** What the trade earns or loses when it sells a part at this price */
export interface Money {
	price: number;
	usd: number;
}

export interface Step {
	icon: string;
	price: number;
	text: string;
	about?: boolean;
}

/** Prices from the highest to the lowest, as on a chart */
export function ladder(steps: Step[], toCopy = false) {
	const show = toCopy ? plainPrice : nicePrice;
	return column(
		steps
			.toSorted((a, b) => b.price - a.price)
			.map(({ icon, price, text, about }) => [
				icon,
				`${about ? '~' : ''}${show(price)}`,
				text
			]),
		!toCopy
	);
}
