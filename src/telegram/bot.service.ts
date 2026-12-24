import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown
} from '@nestjs/common';
import { coin, esc } from '../common/look';
import { reason } from '../common/reason';
import { AppConfig } from '../config/app.config';
import { EXCHANGE, type ExchangeClient } from '../exchange/exchange.types';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { keptTakes, netPnl, type Num, takeSplit } from '../risk/risk';
import { SettingsService } from '../signals/settings.service';
import { channelStats, periodStats } from '../trading/stats';
import { scaleOf, scalePrice } from '../trading/symbols';
import { ACTIVE_STATUSES } from '../trading/trading.constants';
import { TradingService } from '../trading/trading.service';
import { BotApi, BotError } from './bot.api';
import { NotifierService } from './notifier.service';
import { TelegramService } from './telegram.service';
import {
	formatLast,
	formatOpen,
	formatStats,
	formatStatus,
	type OpenItem,
	timeZone
} from './bot.format';

interface Update {
	update_id: number;
	message?: { chat: { id: number }; from?: { id: number }; text?: string };
}

type Command =
	'help' | 'open' | 'stats' | 'last' | 'status' | 'pause' | 'resume';

const BUTTONS: Record<string, Command> = {
	'📈 Открытые': 'open',
	'📊 Статистика': 'stats',
	'📜 Последние': 'last',
	'⚙️ Статус': 'status'
};

const KEYBOARD = {
	keyboard: [
		[{ text: '📈 Открытые' }, { text: '📊 Статистика' }],
		[{ text: '📜 Последние' }, { text: '⚙️ Статус' }]
	],
	resize_keyboard: true,
	is_persistent: true
};

const COMMANDS = [
	{ command: 'open', description: 'Открытые сделки' },
	{ command: 'stats', description: 'Статистика' },
	{ command: 'last', description: 'Последние сделки' },
	{ command: 'status', description: 'Режим, баланс, лимиты' },
	{ command: 'pause', description: 'Не открывать новые сделки' },
	{ command: 'resume', description: 'Снова открывать сделки' }
];

type Position = Prisma.PositionGetPayload<{
	include: { signal: { include: { channel: true } }; orders: true };
}>;

/** Conflicts in a row before the owner hears about a second copy */
const CONFLICTS = 3;

export function commandOf(text: string): Command | null {
	const trimmed = text.trim();
	if (BUTTONS[trimmed]) return BUTTONS[trimmed];
	const name = /^\/(\w+)/.exec(trimmed)?.[1]?.toLowerCase();
	if (name === 'start' || name === 'help') return 'help';
	return COMMANDS.some(item => item.command === name)
		? (name as Command)
		: null;
}

function startOfDay() {
	const date = new Date();
	date.setHours(0, 0, 0, 0);
	return date;
}

@Injectable()
export class BotService
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly logger = new Logger('Bot');
	private readonly abort = new AbortController();
	private offset = 0;

	constructor(
		private readonly config: AppConfig,
		private readonly prisma: PrismaService,
		private readonly bot: BotApi,
		private readonly telegram: TelegramService,
		private readonly settings: SettingsService,
		private readonly trading: TradingService,
		@Inject(EXCHANGE) private readonly exchange: ExchangeClient,
		private readonly notifier: NotifierService
	) {}

	onApplicationBootstrap() {
		if (!this.bot.enabled) return;
		void this.poll();
	}

	onApplicationShutdown() {
		this.abort.abort();
	}

	private async poll() {
		for (let attempt = 1; !this.abort.signal.aborted; attempt++) {
			try {
				const me = await this.bot.call<{ username: string }>('getMe', {});
				await this.bot.call('setMyCommands', { commands: COMMANDS });
				this.logger.log(`Bot @${me.username} is on`);
				break;
			} catch (error) {
				this.logger.error(`Bot is off (try ${attempt}): ${reason(error)}`);
				await new Promise(resolve =>
					setTimeout(resolve, Math.min(60_000, attempt * 5000))
				);
			}
		}
		let taken = 0;
		while (!this.abort.signal.aborted) {
			try {
				const updates = await this.bot.call<Update[]>(
					'getUpdates',
					{ offset: this.offset, timeout: 30, allowed_updates: ['message'] },
					this.abort.signal
				);
				taken = 0;
				for (const update of updates) {
					this.offset = update.update_id + 1;
					if (update.message) await this.handle(update.message);
				}
			} catch (error) {
				if (this.abort.signal.aborted) return;
				this.logger.warn(`Bot poll failed: ${reason(error)}`);
				// One conflict is normal right after a restart
				const conflict = error instanceof BotError && error.code === 409;
				taken = conflict ? taken + 1 : 0;
				if (taken === CONFLICTS) {
					await this.notifier.alert(
						'bot',
						'⚠️ Another copy of the bot runs with the same TG_BOT_TOKEN and takes the commands. Two copies would also trade twice, stop one of them'
					);
				}
				await new Promise(resolve => setTimeout(resolve, 5000));
			}
		}
	}

	private async handle(message: NonNullable<Update['message']>) {
		const from = String(message.from?.id ?? '');
		const owner = this.bot.ownerId;
		if (!owner || from !== owner) {
			this.logger.warn(`Ignored a message from ${from}`);
			return;
		}
		const command = commandOf(message.text ?? '');
		if (!command) return;
		try {
			const text = await this.answer(command);
			await this.bot.send(String(message.chat.id), text, {
				parse_mode: 'HTML',
				reply_markup: KEYBOARD
			});
		} catch (error) {
			this.logger.warn(`Bot ${command} failed: ${reason(error)}`);
			await this.bot
				.send(String(message.chat.id), `Ошибка: ${reason(error)}`)
				.catch(() => undefined);
		}
	}

	private async answer(command: Command) {
		switch (command) {
			case 'help':
				return [
					'👋 <b>Я копирую сделки из канала на WEEX</b>',
					'',
					'Присылаю каждое действие: вход, перенос стопа, тейки, закрытие.',
					'',
					'📈 /open  открытые сделки',
					'📊 /stats  статистика',
					'📜 /last  последние сделки',
					'⚙️ /status  режим, баланс, лимиты',
					'⏸ /pause  не открывать новые сделки',
					'▶️ /resume  снова открывать'
				].join('\n');
			case 'open':
				return this.open();
			case 'stats':
				return this.stats();
			case 'last':
				return this.last();
			case 'status':
				return this.status();
			case 'pause':
				return this.pause();
			case 'resume':
				await this.settings.setPaused(false);
				return '▶️ <b>Бот снова торгует</b>\nНовые сигналы открываются как обычно';
		}
	}

	private async pause() {
		await this.settings.setPaused(true);
		const text =
			'⏸ <b>Бот на паузе</b>\nНовые сделки не открываются, открытые ведутся дальше';
		const limits = await this.trading.waitingLimits();
		if (!limits.length) return text;
		return `${text}\n\n⚠️ Уже стоят лимитки: <b>${esc(limits.map(coin).join(', '))}</b>. Они ещё могут сработать, если они не нужны, отмени их на WEEX`;
	}

	private async open() {
		const positions = await this.prisma.position.findMany({
			where: { status: { in: ACTIVE_STATUSES }, dryRun: this.config.dryRun },
			include: {
				signal: { include: { channel: true } },
				orders: { where: { kind: 'TAKE_PROFIT', status: 'NEW' } }
			},
			orderBy: { id: 'asc' }
		});
		const prices = new Map<string, number | null>();
		for (const symbol of new Set(positions.map(item => item.symbol))) {
			prices.set(
				symbol,
				await this.exchange.lastPrice(symbol).catch(() => null)
			);
		}
		return formatOpen(
			positions.map(item =>
				this.openItem(item, prices.get(item.symbol) ?? null)
			)
		);
	}

	private openItem(item: Position, price: number | null): OpenItem {
		const { symbol, side, status, leverage } = item;
		const entry = item.entryPrice ?? item.signal.entry;
		// A market order that is not filled yet has no price of its own
		const from = Number(entry ?? price ?? 0);
		const usdAt = (at: number, qty: Num) =>
			netPnl(side, from, at, qty, this.config.risk.feeRate).toNumber();
		return {
			symbol,
			side,
			status,
			leverage,
			entry: entry === null ? null : Number(entry),
			stop: Number(item.stopPrice),
			stopUsd: usdAt(Number(item.stopPrice), String(item.remainingQty)),
			qty: Number(item.qty),
			remainingQty: Number(item.remainingQty),
			riskUsd: Number(item.riskUsd),
			price,
			realizedUsd: Number(item.pnlUsd ?? 0),
			takes: this.takesOf(item).map(take => ({
				price: take.price,
				usd: usdAt(take.price, take.qty)
			}))
		};
	}

	private takesOf({ status, side, symbol, signal, orders, ...item }: Position) {
		if (status !== 'PENDING') {
			const takes = orders.map(order => ({
				price: String(order.price),
				qty: String(order.qty)
			}));
			return keptTakes(side, takes, String(item.remainingQty));
		}
		// They are placed after the fill, here is what the bot plans
		const targets = signal.targets as number[];
		const percents = takeSplit(
			targets.length,
			signal.channel.takeSplit as number[] | null
		);
		const scale = scaleOf(symbol, signal.symbol);
		return targets.map((target, index) => ({
			price: scalePrice(target, scale),
			qty: (Number(item.qty) * percents[index]!) / 100
		}));
	}

	private async stats() {
		const week = new Date(Date.now() - 7 * 24 * 3600 * 1000);
		const [today, last7, all, channels] = await Promise.all([
			periodStats(this.prisma, startOfDay(), this.config.dryRun),
			periodStats(this.prisma, week, this.config.dryRun),
			periodStats(this.prisma, null, this.config.dryRun),
			channelStats(this.prisma, this.config.dryRun)
		]);
		return formatStats(
			[
				['📅', `Сегодня с 00:00, ${timeZone()}`, today],
				['🗓', '7 дней', last7],
				['📊', 'Всё время', all]
			],
			channels
		);
	}

	private async last() {
		const rows = await this.prisma.position.findMany({
			where: { status: 'CLOSED', dryRun: this.config.dryRun },
			orderBy: { closedAt: 'desc' },
			take: 10
		});
		return formatLast(
			rows.map(row => ({
				symbol: row.symbol,
				side: row.side,
				pnl: Number(row.pnlUsd ?? 0),
				r: Number(row.resultR ?? 0),
				closedAt: row.closedAt
			}))
		);
	}

	private async status() {
		const risk = this.config.risk;
		return formatStatus({
			dryRun: this.config.dryRun,
			paused: await this.settings.isPaused(),
			telegram: this.telegram.connected,
			problems: this.telegram.problems,
			balance: await this.exchange.balance().catch(() => null),
			open: await this.prisma.position.count({
				where: { status: { in: ACTIVE_STATUSES }, dryRun: this.config.dryRun }
			}),
			maxOpen: risk.maxOpenPositions,
			riskUsd: risk.riskPerTradeUsd,
			riskPct: risk.riskPerTradePct,
			riskByTopic: [...risk.riskByTopic],
			lossToday: await this.trading.lossToday(),
			lossLimit: risk.dailyLossLimitUsd,
			maxLeverage: risk.maxLeverage
		});
	}
}
