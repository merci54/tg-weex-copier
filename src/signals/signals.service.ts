import { needsAi } from '../ai/ai.gate';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import {
	MESSAGE_RECEIVED,
	SIGNAL_PARSED,
	UPDATE_PARSED,
	type MessageReceivedEvent,
	type SignalParsedEvent,
	type UpdateParsedEvent
} from '../common/events';
import { combine } from '../ai/ai.result';
import { Serial, TradingLock } from '../common/serial';
import { ClaudeReader } from '../ai/claude.reader';
import { AppConfig } from '../config/app.config';
import { parseMessage } from '../parser/signal.parser';
import type { ParseResult, ParsedSignal } from '../parser/signal.types';
import { PrismaService } from '../prisma/prisma.service';
import { NotifierService } from '../telegram/notifier.service';

const STALE_UPDATE_MIN = 15;

export function editedFields(
	saved: {
		symbol: string;
		side: string;
		entry: { toString(): string } | null;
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

@Injectable()
export class SignalsService {
	private readonly logger = new Logger(SignalsService.name);

	private readonly reader: ClaudeReader;

	private readonly queue = new Serial();

	constructor(
		private readonly prisma: PrismaService,
		private readonly events: EventEmitter2,
		private readonly notifier: NotifierService,
		private readonly lock: TradingLock,
		config: AppConfig
	) {
		this.reader = new ClaudeReader(config.ai.apiKey, config.ai.model);
		this.logger.log(
			this.reader.enabled
				? `AI check is on (${config.ai.model})`
				: 'AI check is off, set ANTHROPIC_API_KEY to turn it on'
		);
	}

	@OnEvent(MESSAGE_RECEIVED, { async: true, promisify: true })
	onMessage(message: MessageReceivedEvent) {
		return this.queue.run(async () => {
			try {
				const result = await this.analyze(message);
				await this.lock.run(() => this.apply(message, result));
			} catch (error) {
				const text = (error as Error).message;
				this.logger.error(`Message ${message.messageId}: ${text}`);
				await this.notifier.alert(
					'message',
					`❌ Could not handle message ${message.messageId}: ${text}`
				);
			}
		});
	}

	private async apply(message: MessageReceivedEvent, result: ParseResult) {
		if (result.kind === 'update' && !message.edited) {
			const ageMin = (Date.now() - message.postedAt.getTime()) / 60000;
			if (ageMin > STALE_UPDATE_MIN) {
				await this.notifier.send(
					`⏭ Old update "${result.action}" from ${Math.round(ageMin)} min ago was not applied, check it by hand`
				);
				return;
			}
			const event: UpdateParsedEvent = {
				channelId: message.channelId,
				messageId: message.messageId,
				replyToId: message.replyToId,
				topic: message.topic,
				signalId: await this.findRepliedSignal(
					message.channelId,
					message.replyToId
				),
				update: result
			};
			await this.events.emitAsync(UPDATE_PARSED, event);
			return;
		}
		if (result.kind !== 'signal') return;

		const exists = await this.prisma.signal.findUnique({
			where: {
				channelId_messageId: {
					channelId: message.channelId,
					messageId: message.messageId
				}
			}
		});
		if (exists) {
			const changed = editedFields(exists, result);
			if (changed.length) {
				await this.notifier.send(
					`⚠️ Signal #${exists.id} ${exists.symbol} was edited (${changed.join(', ')}), the bot keeps the first version, check it by hand`
				);
			}
			if (Number(exists.stop) === result.stop) return;
			this.logger.log(
				`Signal #${exists.id} edited: stop ${exists.stop} → ${result.stop}`
			);
			await this.prisma.signal.update({
				where: { id: exists.id },
				data: { stop: result.stop }
			});
			const event: UpdateParsedEvent = {
				channelId: message.channelId,
				messageId: message.messageId,
				replyToId: null,
				topic: exists.topic,
				signalId: exists.id,
				update: {
					kind: 'update',
					action: 'MOVE_STOP',
					symbol: result.symbol,
					price: result.stop,
					all: false,
					partial: false,
					percent: null,
					ofInitial: false,
					take: null
				}
			};
			await this.events.emitAsync(UPDATE_PARSED, event);
			return;
		}

		const signal = await this.prisma.signal.create({
			data: {
				channelId: message.channelId,
				messageId: message.messageId,
				topic: message.topic,
				symbol: result.symbol,
				side: result.side,
				entry: result.entry,
				stop: result.stop,
				targets: result.targets
			}
		});
		this.logger.log(
			`Signal #${signal.id} ${result.side} ${result.symbol} entry=${result.entry ?? 'market'} stop=${result.stop} targets=${result.targets.join(',')}`
		);
		const event: SignalParsedEvent = {
			signalId: signal.id,
			channelId: message.channelId,
			topic: message.topic ?? null,
			postedAt: message.postedAt,
			signal: result
		};
		await this.events.emitAsync(SIGNAL_PARSED, event);
	}

	async analyze(message: MessageReceivedEvent): Promise<ParseResult> {
		const parsed = parseMessage(message.text);
		if (!this.reader.enabled || !needsAi(message.text, parsed)) return parsed;
		let ai: ParseResult | null = null;
		try {
			ai = await this.reader.read(
				message.text,
				await this.repliedText(message.channelId, message.replyToId)
			);
		} catch (error) {
			const text = (error as Error).message;
			this.logger.warn(
				`AI failed on message ${message.messageId}, using parser: ${text}`
			);
			await this.notifier.alert(
				'ai',
				`⚠️ AI check failed, using the parser alone: ${text}`
			);
		}
		const { result, source, conflict } = combine(parsed, ai);
		if (conflict) {
			this.logger.warn(`Message ${message.messageId}: ${conflict}`);
			await this.notifier.send(
				`⚠️ Parser and AI disagree, skipped. ${conflict}\n\n${message.text.slice(0, 500)}`
			);
		} else if (result.kind !== 'none') {
			this.logger.log(
				`Message ${message.messageId}: ${result.kind} by ${source}`
			);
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
