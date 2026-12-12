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
			this.logger.log(
				`Signal ${exists.id} was edited in the channel, keeping the first version`
			);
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
}
