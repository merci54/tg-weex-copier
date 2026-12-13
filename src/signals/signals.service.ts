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
import { ClaudeReader } from '../ai/claude.reader';
import { AppConfig } from '../config/app.config';
import { parseMessage } from '../parser/signal.parser';
import type { ParseResult } from '../parser/signal.types';
import { PrismaService } from '../prisma/prisma.service';
import { NotifierService } from '../telegram/notifier.service';

@Injectable()
export class SignalsService {
	private readonly logger = new Logger(SignalsService.name);

	private readonly reader: ClaudeReader;

	constructor(
		private readonly prisma: PrismaService,
		private readonly events: EventEmitter2,
		private readonly notifier: NotifierService,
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
	async onMessage(message: MessageReceivedEvent) {
		const result = await this.analyze(message);

		if (result.kind === 'update' && !message.edited) {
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
			postedAt: message.postedAt,
			signal: result
		};
		await this.events.emitAsync(SIGNAL_PARSED, event);
	}

	async analyze(message: MessageReceivedEvent): Promise<ParseResult> {
		const parsed = parseMessage(message.text);
		if (!this.reader.enabled) return parsed;
		let ai: ParseResult | null = null;
		try {
			ai = await this.reader.read(
				message.text,
				await this.repliedText(message.channelId, message.replyToId)
			);
		} catch (error) {
			this.logger.warn(
				`AI failed on message ${message.messageId}, using parser: ${(error as Error).message}`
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
