import {
	BeforeApplicationShutdown,
	Injectable,
	Logger,
	OnApplicationBootstrap
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { needsAi } from '../ai/ai.gate';
import { combine, describeUpdate } from '../ai/ai.result';
import { ClaudeReader } from '../ai/claude.reader';
import {
	MESSAGE_RECEIVED,
	SIGNAL_PARSED,
	UPDATE_PARSED,
	type MessageReceivedEvent,
	type SignalParsedEvent,
	type UpdateParsedEvent
} from '../common/events';
import { reason } from '../common/reason';
import { Serial, TradingLock } from '../common/serial';
import { within } from '../common/within';
import { AppConfig } from '../config/app.config';
import type { Position, Signal } from '../generated/prisma/client';
import { parseMessage } from '../parser/signal.parser';
import type {
	ParseResult,
	ParsedSignal,
	ParsedUpdate
} from '../parser/signal.types';
import { PrismaService } from '../prisma/prisma.service';
import { NotifierService } from '../telegram/notifier.service';
import { ACTIVE_STATUSES, BY_HAND } from '../trading/trading.constants';
import { SettingsService } from './settings.service';

/** Older posts are history: nothing is opened or closed by them */
const STALE_MIN = 15;
const SHUTDOWN_LIMIT_MS = 30_000;
/** Postgres restarts itself after an update, that takes some seconds */
const RETRY_MS = [3000, 10_000, 30_000];
/** The setting with the last raw post the bot has finished with */
const LAST_POST = 'last_post';

const minutesSince = (date: Date) => (Date.now() - date.getTime()) / 60_000;

function say(read: ParseResult | null) {
	if (read?.kind === 'update') return describeUpdate(read);
	return read?.kind === 'none' ? `none (${read.reason})` : read?.kind;
}

/** What the edit of a signal changed in the trade */
export function editedFields(
	saved: {
		symbol: string;
		side: string;
		entry: { toString(): string } | number | null;
		targets: unknown;
	},
	edit: ParsedSignal
) {
	const changed: string[] = [];
	if (saved.symbol !== edit.symbol) changed.push(`symbol ${edit.symbol}`);
	if (saved.side !== edit.side) changed.push(`side ${edit.side}`);
	const entry = saved.entry === null ? null : Number(saved.entry.toString());
	if (entry !== edit.entry) changed.push(`entry ${edit.entry ?? 'market'}`);
	if (JSON.stringify(saved.targets) !== JSON.stringify(edit.targets)) {
		changed.push(`targets ${edit.targets.join(', ')}`);
	}
	return changed;
}

/** `sold`: a part was or may have been closed by an earlier version */
type Command = ParsedUpdate & { sold?: boolean };

@Injectable()
export class SignalsService
	implements OnApplicationBootstrap, BeforeApplicationShutdown
{
	private readonly logger = new Logger(SignalsService.name);

	private readonly reader: ClaudeReader;

	private readonly queue = new Serial();

	private readonly startedAt = new Date();

	/** The command each post gave, to see what an edit changes */
	private readonly commands = new Map<string, Command | null>();

	constructor(
		private readonly prisma: PrismaService,
		private readonly events: EventEmitter2,
		private readonly notifier: NotifierService,
		private readonly lock: TradingLock,
		private readonly settings: SettingsService,
		private readonly config: AppConfig
	) {
		this.reader = new ClaudeReader(config.ai.apiKey, config.ai.model);
		this.logger.log(
			this.reader.enabled
				? `AI check is on (${config.ai.model})`
				: 'AI check is off, set ANTHROPIC_API_KEY to turn it on'
		);
	}

	async onApplicationBootstrap() {
		await this.reportLostPosts();
		await this.finishSignals();
	}

	/** After a crash nobody reads again a post that is already saved */
	private async reportLostPosts() {
		const last = await this.settings.get(LAST_POST);
		if (last === null) return;
		const lost = await this.prisma.rawMessage.findMany({
			where: { id: { gt: Number(last) }, receivedAt: { lt: this.startedAt } },
			orderBy: { id: 'asc' }
		});
		for (const post of lost) {
			await this.notifier.send(
				`⚠️ The bot stopped while it had this post in work, check by hand what is done\n\n${await this.quote(post)}`
			);
			await this.settings.set(LAST_POST, String(post.id));
		}
	}

	/** Signals the bot had in work when it stopped */
	private async finishSignals() {
		const unfinished = await this.prisma.signal.findMany({
			where: { status: 'NEW' },
			include: { position: true }
		});
		for (const { id, side, symbol, position } of unfinished) {
			await this.prisma.signal.update({
				where: { id },
				data: position
					? { status: 'OPENED' }
					: { status: 'FAILED', skipReason: 'the bot was restarted' }
			});
			if (position) continue;
			await this.notifier.send(
				`⚠️ ${side} ${symbol}: not opened, the bot was restarted at that moment. Decide by hand`
			);
		}
	}

	/** Telegram is silent by now, so the queue only gets shorter */
	async beforeApplicationShutdown() {
		await within(SHUTDOWN_LIMIT_MS, this.queue.idle()).catch(error =>
			this.logger.error(`Posts not handled: ${reason(error)}`)
		);
	}

	@OnEvent(MESSAGE_RECEIVED, { async: true, promisify: true })
	async onMessage(message: MessageReceivedEvent) {
		return this.queue.run(async () => {
			await this.handle(message);
			await this.settings
				.set(LAST_POST, String(message.rawId))
				.catch(error =>
					this.logger.warn(`Last post is not saved: ${reason(error)}`)
				);
		});
	}

	private async handle(message: MessageReceivedEvent) {
		if (message.edited && message.previous === null) {
			this.logger.log(`Message ${message.messageId}: an old post was edited`);
			return;
		}
		const post = await this.quote(message);
		try {
			const result = await this.analyze(message, post);
			// Only the database fails here, and always before the trading part
			for (const pause of [...RETRY_MS, null]) {
				try {
					await this.lock.run(() => this.apply(message, result, post));
					return;
				} catch (error) {
					if (pause === null) throw error;
					this.logger.warn(`Message ${message.messageId}: ${reason(error)}`);
					await new Promise(resolve => setTimeout(resolve, pause));
				}
			}
		} catch (error) {
			this.logger.error(`Message ${message.messageId}: ${reason(error)}`);
			await this.notifier.send(
				`❌ Could not handle a post, check it by hand: ${reason(error)}\n\n${post}`
			);
		}
	}

	/** The post as the owner sees it in a message of the bot */
	private async quote({
		channelId,
		topic,
		messageId,
		text
	}: Pick<MessageReceivedEvent, 'channelId' | 'topic' | 'messageId' | 'text'>) {
		const channel = await this.prisma.channel
			.findUnique({ where: { id: channelId } })
			.catch(() => null);
		const short = text.length > 500 ? `${text.slice(0, 500)}…` : text;
		if (!channel) return short;
		const path = [channel.tgId, topic, messageId].filter(part => part !== null);
		return `${short}\nhttps://t.me/c/${path.join('/')}`;
	}

	private async apply(
		message: MessageReceivedEvent,
		result: ParseResult,
		post: string
	) {
		const { channelId, messageId } = message;
		const saved = await this.prisma.signal.findUnique({
			where: { channelId_messageId: { channelId, messageId } },
			include: { position: true }
		});
		if (result.kind === 'signal') {
			if (saved) return this.onEditedSignal(message, saved, result, post);
			return this.onNewSignal(message, result, post);
		}
		const update = result.kind === 'update' ? result : null;
		const before = this.commandBefore(message);
		// After a restart it is not known whether Claude alone saw a part
		const sold =
			before !== null &&
			(before === undefined ||
				before.partial ||
				before.sold ||
				!this.commands.has(`${channelId}:${messageId}`));
		if (update) {
			const signalId =
				saved?.id ??
				(await this.findRepliedSignal(channelId, message.replyToId));
			await this.onCommand(message, update, before, sold, signalId, post);
		}
		const known = update ?? before;
		if (known !== undefined) {
			this.commands.set(
				`${channelId}:${messageId}`,
				known && { ...known, sold }
			);
		}
		if (this.commands.size > 1000) {
			this.commands.delete(this.commands.keys().next().value!);
		}
	}

	/**
	 * Null when no earlier version of the post gave a command, undefined when
	 * that is not known: before a restart Claude alone could have read one.
	 */
	private commandBefore({
		channelId,
		messageId,
		previous
	}: MessageReceivedEvent): Command | null | undefined {
		const known = this.commands.get(`${channelId}:${messageId}`);
		if (known !== undefined || previous === null) return known ?? null;
		const parsed = parseMessage(previous);
		if (parsed.kind === 'update') return parsed;
		return parsed.kind === 'signal' ? null : undefined;
	}

	private async onCommand(
		message: MessageReceivedEvent,
		update: ParsedUpdate,
		before: Command | null | undefined,
		sold: boolean,
		signalId: number | null,
		post: string
	) {
		let command = update;
		if (before === undefined && update.partial) {
			await this.notifier.send(
				`✏️ The author edited a post into "${describeUpdate(update)}". The bot was restarted since the first version and may have done it already, check it by hand\n\n${post}`
			);
			return;
		}
		if (before) {
			// Without a coin and a reply the first version changed nothing
			const seen = this.commands.has(
				`${message.channelId}:${message.messageId}`
			);
			const otherCoin =
				update.symbol &&
				before.symbol !== update.symbol &&
				(before.symbol || (seen && signalId === null && !before.all));
			if (!otherCoin && describeUpdate(before) === describeUpdate(update)) {
				return;
			}
			const say = (item: ParsedUpdate) =>
				describeUpdate(item) +
				(otherCoin && item.symbol ? ` ${item.symbol}` : '');
			const again = update.action !== 'PARTIAL';
			const does = again
				? `the bot does what is new${update.partial && sold ? ' but closes no part, check it by hand' : ''}`
				: 'close the difference by hand if you agree';
			await this.notifier.send(
				`✏️ The author edited "${say(before)}" into "${say(update)}", ${does}\n\n${post}`
			);
			if (!again) return;
			command = { ...update, partial: update.partial && !sold };
		}
		const { channelId, messageId, replyToId, topic } = message;
		// An old post about no signal in particular can mean an earlier trade
		// and one that was edited before the bot first saw it is just old
		const since =
			signalId === null || !message.edited ? null : message.editedAt;
		const age = minutesSince(since ?? message.postedAt);
		if (age > STALE_MIN) {
			this.logger.warn(`Message ${messageId}: "${update.action}" is too old`);
			if (!(await this.isManaged(channelId, topic, signalId))) return;
			await this.notifier.send(
				`⏭ Old update "${describeUpdate(update)}" from ${Math.round(age)} min ago was not applied, check it by hand\n\n${post}`
			);
			return;
		}
		const event: UpdateParsedEvent = {
			channelId,
			messageId,
			replyToId,
			topic,
			signalId,
			text: post,
			before: before?.action === 'MOVE_STOP' ? before.price : null,
			update: command
		};
		await this.events.emitAsync(UPDATE_PARSED, event);
	}

	/** Is there a trade in this topic, or one the owner opened by hand */
	private async isManaged(
		channelId: number,
		topic: number | null,
		signalId: number | null
	) {
		const open = await this.prisma.position.count({
			where: {
				status: { in: ACTIVE_STATUSES },
				signal: { channelId, topic }
			}
		});
		if (open || signalId === null) return open > 0;
		const signal = await this.prisma.signal.findUnique({
			where: { id: signalId }
		});
		return signal?.skipReason === BY_HAND;
	}

	private async onNewSignal(
		message: MessageReceivedEvent,
		result: ParsedSignal,
		post: string
	) {
		const { channelId, messageId, topic } = message;
		const { symbol, side, entry, stop, targets } = result;
		const signal = await this.prisma.signal.create({
			data: { channelId, messageId, topic, symbol, side, entry, stop, targets }
		});
		this.logger.log(
			`Signal #${signal.id} ${side} ${symbol} entry=${entry ?? 'market'} stop=${stop} targets=${targets.join(',')}`
		);
		await this.trade(signal.id, message, result, post);
	}

	/** Authors often post a signal without targets and add them by an edit */
	private async trade(
		signalId: number,
		message: MessageReceivedEvent,
		signal: ParsedSignal,
		post: string
	) {
		const { channelId, topic, previous, postedAt, editedAt } = message;
		const completed =
			previous !== null &&
			parseMessage(previous).kind !== 'signal' &&
			minutesSince(postedAt) <= STALE_MIN;
		const event: SignalParsedEvent = {
			signalId,
			channelId,
			topic,
			postedAt,
			completedAt: (completed && editedAt) || postedAt,
			text: post,
			signal
		};
		await this.events.emitAsync(SIGNAL_PARSED, event);
	}

	private async onEditedSignal(
		message: MessageReceivedEvent,
		saved: Signal & { position: Position | null },
		now: ParsedSignal,
		post: string
	) {
		const { id, position } = saved;
		const parsed = parseMessage(message.previous ?? '');
		const before = parsed.kind === 'signal' ? parsed : saved;
		const changed = editedFields(before, now);
		const stopChanged = Number(saved.stop) !== now.stop;
		// The post comes again when the database saved the signal without an answer
		const untraded =
			parsed.kind !== 'signal' && saved.status === 'NEW' && !position;
		if (!changed.length && !stopChanged && !untraded) return;
		const edited = [...changed, `stop ${now.stop}`].join(', ');
		this.logger.log(`Signal #${id} edited: ${edited}`);

		if (!position) {
			// Tried again and found too old, it would no longer count as by hand
			const byHand = saved.skipReason === BY_HAND;
			const limit = byHand ? this.config.risk.maxSignalAgeMin : STALE_MIN;
			if (minutesSince(message.postedAt) > limit) {
				if (!byHand) return;
				// The next edit is compared with this stop
				await this.prisma.signal.update({
					where: { id },
					data: { stop: now.stop }
				});
				await this.notifier.send(
					`✋ ${saved.symbol}: the author edited the signal (${edited}). If you opened it by hand, do the same on WEEX\n\n${post}`
				);
				return;
			}
			const { symbol, side, entry, stop, targets } = now;
			await this.prisma.signal.update({
				where: { id },
				data: {
					symbol,
					side,
					entry,
					stop,
					targets,
					status: 'NEW',
					skipReason: null
				}
			});
			await this.trade(id, message, now, post);
			if (!byHand || saved.symbol !== symbol || saved.side !== side) return;
			const after = await this.prisma.signal.findUnique({
				where: { id },
				include: { position: true }
			});
			if (!after || after.position || after.skipReason === BY_HAND) return;
			// The owner may be in the trade already, the next posts still matter
			await this.prisma.signal.update({
				where: { id },
				data: { status: 'SKIPPED', skipReason: BY_HAND }
			});
			await this.notifier.send(
				`✋ ${symbol}: the author edited the signal (${edited}). If you opened it by hand, do the same on WEEX\n\n${post}`
			);
			return;
		}
		if (!ACTIVE_STATUSES.includes(position.status)) return;
		if (changed.length) {
			await this.notifier.send(
				`⚠️ Signal #${id} ${saved.symbol} was edited (${changed.join(', ')}), the bot keeps the first version, check it by hand\n\n${post}`
			);
		}
		if (!stopChanged) return;
		if (saved.symbol !== now.symbol || saved.side !== now.side) return;

		await this.prisma.signal.update({
			where: { id },
			data: { stop: now.stop }
		});
		const event: UpdateParsedEvent = {
			channelId: message.channelId,
			messageId: message.messageId,
			replyToId: null,
			topic: saved.topic,
			signalId: id,
			text: post,
			before: Number(saved.stop),
			update: {
				kind: 'update',
				action: 'MOVE_STOP',
				symbol: now.symbol,
				price: now.stop,
				all: false,
				partial: false,
				percent: null,
				ofInitial: false,
				take: null
			}
		};
		await this.events.emitAsync(UPDATE_PARSED, event);
	}

	async analyze(
		message: MessageReceivedEvent,
		post: string
	): Promise<ParseResult> {
		const parsed = parseMessage(message.text);
		const ask = this.reader.enabled && needsAi(message.text, parsed);
		let ai: ParseResult | null = null;
		try {
			if (ask) {
				ai = await this.reader.read(
					message.text,
					await this.repliedText(message.channelId, message.replyToId)
				);
			}
		} catch (error) {
			this.logger.warn(
				`AI failed on message ${message.messageId}, using parser: ${reason(error)}`
			);
			const alone =
				parsed.kind === 'none'
					? 'sees no command in it'
					: `reads it as ${say(parsed)}`;
			await this.notifier.send(
				`⚠️ Claude did not check this post (${reason(error)}), the bot alone ${alone}\n\n${post}`
			);
		}
		const { result, source, conflict, note } = combine(parsed, ai);
		this.logger.log(
			`Message ${message.messageId}: parser ${say(parsed)}, AI ${say(ai)}, done by ${source}: ${say(result)}`
		);
		if (conflict) {
			await this.notifier.send(`⚠️ Nothing is done: ${conflict}\n\n${post}`);
		} else if (note) {
			await this.notifier.send(`ℹ️ The bot goes on, but ${note}\n\n${post}`);
		} else if (parsed.kind === 'update' && ai?.kind === 'none') {
			const { channelId, topic, replyToId } = message;
			const signalId = await this.findRepliedSignal(channelId, replyToId);
			if (signalId && (await this.isManaged(channelId, topic, signalId))) {
				await this.notifier.send(
					`ℹ️ It looks like "${describeUpdate(parsed)}", but Claude says it is not a command (${ai.reason}), so nothing is done\n\n${post}`
				);
			}
		}
		return result;
	}

	private async repliedText(channelId: number, replyToId: bigint | null) {
		if (replyToId === null) return null;
		const raw = await this.prisma.rawMessage.findFirst({
			where: { channelId, messageId: replyToId },
			orderBy: { version: 'desc' }
		});
		return raw?.text ?? null;
	}

	async findRepliedSignal(channelId: number, replyToId: bigint | null) {
		let messageId = replyToId;
		for (let hop = 0; messageId !== null && hop < 3; hop++) {
			const signal = await this.prisma.signal.findUnique({
				where: { channelId_messageId: { channelId, messageId } }
			});
			if (signal) return signal.id;
			const raw = await this.prisma.rawMessage.findFirst({
				where: { channelId, messageId },
				orderBy: { version: 'desc' }
			});
			messageId = raw?.replyToId ?? null;
		}
		return null;
	}
}
