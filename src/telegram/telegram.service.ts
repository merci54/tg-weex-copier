import {
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { AppConfig } from '../config/app.config';
import { MESSAGE_RECEIVED, MessageReceivedEvent } from '../common/events';
import { PrismaService } from '../prisma/prisma.service';
import { needsDialogs, normalizeChannel } from './channel';

@Injectable()
export class TelegramService
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly logger = new Logger(TelegramService.name);
	private client: TelegramClient | null = null;
	private channels = new Map<string, number>();

	constructor(
		private readonly config: AppConfig,
		private readonly prisma: PrismaService,
		private readonly events: EventEmitter2
	) {}

	get connected() {
		return this.client !== null;
	}

	async onApplicationBootstrap() {
		const { apiId, apiHash, session, channels } = this.config.telegram;
		if (!apiId || !apiHash || !session) {
			this.logger.warn(
				'Telegram is off: set TG_API_ID, TG_API_HASH and TG_SESSION (npm run tg:login)'
			);
			return;
		}
		if (!channels.length) {
			this.logger.warn('TG_CHANNELS is empty, nothing to read');
		}
		const client = new TelegramClient(
			new StringSession(session),
			apiId,
			apiHash,
			{
				connectionRetries: 5,
				catchUp: false
			}
		);
		await client.connect();
		if (!(await client.checkAuthorization())) {
			this.logger.error('TG_SESSION is not valid, run npm run tg:login again');
			await client.disconnect();
			return;
		}
		this.client = client;

		const targets = channels.map(normalizeChannel);
		if (needsDialogs(targets)) await client.getDialogs({ limit: 500 });
		const watched: (string | number)[] = [];

		for (const [index, target] of targets.entries()) {
			const name = channels[index]!;
			try {
				const entity = await client.getEntity(target);
				const tgId = BigInt(String(entity.id));
				const title = 'title' in entity ? String(entity.title) : name;
				const username =
					'username' in entity && entity.username
						? String(entity.username)
						: null;
				const channel = await this.prisma.channel.upsert({
					where: { tgId },
					update: { title, username },
					create: { tgId, title, username }
				});
				this.channels.set(String(entity.id), channel.id);
				watched.push(target);
				this.logger.log(`Listening ${title} (${name})`);
			} catch (error) {
				this.logger.error(
					`Cannot open channel ${name}: ${(error as Error).message}`
				);
			}
		}

		if (!this.channels.size) return;
		client.updates.watch(
			watched,
			async update => {
				if (
					update.className !== 'UpdateNewChannelMessage' &&
					update.className !== 'UpdateEditChannelMessage'
				) {
					return;
				}
				await this.handle(
					update.message,
					update.className === 'UpdateEditChannelMessage'
				);
			},
			{ events: ['newChannelMessage', 'editChannelMessage'] }
		);
		client.updates.catch(error =>
			this.logger.error(`update failed: ${error.message}`)
		);
	}

	private async handle(message: Api.TypeMessage, edited: boolean) {
		if (message.className !== 'Message' || !message.message) return;
		const peer = message.peerId;
		if (peer.className !== 'PeerChannel') return;
		const channelId = this.channels.get(String(peer.channelId));
		if (!channelId) return;

		const messageId = BigInt(message.id);
		const last = await this.prisma.rawMessage.findFirst({
			where: { channelId, messageId },
			orderBy: { version: 'desc' }
		});
		if (last && last.text === message.message) return;

		await this.prisma.rawMessage.create({
			data: {
				channelId,
				messageId,
				version: (last?.version ?? 0) + 1,
				text: message.message,
				postedAt: new Date(message.date * 1000),
				editedAt: message.editDate ? new Date(message.editDate * 1000) : null
			}
		});

		const event: MessageReceivedEvent = {
			channelId,
			messageId,
			text: message.message,
			postedAt: new Date(message.date * 1000),
			edited: edited || Boolean(last)
		};
		this.events.emit(MESSAGE_RECEIVED, event);
	}

	async sendToSelf(text: string) {
		if (!this.client) return;
		await this.client.sendMessage('me', { message: text });
	}

	async onApplicationShutdown() {
		await this.client?.disconnect();
	}
}
