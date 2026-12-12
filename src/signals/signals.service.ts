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
import { parseMessage } from '../parser/signal.parser';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SignalsService {
	private readonly logger = new Logger(SignalsService.name);

	constructor(
		private readonly prisma: PrismaService,
		private readonly events: EventEmitter2
	) {}

	@OnEvent(MESSAGE_RECEIVED, { async: true, promisify: true })
	async onMessage(message: MessageReceivedEvent) {
		const result = parseMessage(message.text);

		if (result.kind === 'update' && !message.edited) {
			const event: UpdateParsedEvent = {
				channelId: message.channelId,
				messageId: message.messageId,
				replyToId: message.replyToId,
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
				signalId: exists.id,
				update: {
					kind: 'update',
					action: 'MOVE_STOP',
					symbol: result.symbol,
					price: result.stop,
					all: false
				}
			};
			await this.events.emitAsync(UPDATE_PARSED, event);
			return;
		}

		const signal = await this.prisma.signal.create({
			data: {
				channelId: message.channelId,
				messageId: message.messageId,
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
