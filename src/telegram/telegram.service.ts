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
import { needsDialogs, parseChannel, replyToOf, topicOf } from './channel';

@Injectable()
export class TelegramService
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly logger = new Logger(TelegramService.name);
	private client: TelegramClient | null = null;
	selfId: string | null = null;
	private channels = new Map<
		string,
		{ id: number; topics: Set<number> | null }
	>();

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
		this.selfId = String((await client.getMe()).id);

		const targets = channels.map(parseChannel);
		if (needsDialogs(targets)) await client.getDialogs({ limit: 500 });
		const watched = new Set<string | number>();

		for (const [index, target] of targets.entries()) {
			const name = channels[index]!;
			try {
				const entity = await client.getEntity(target.peer);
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
				const key = String(entity.id);
				const known = this.channels.get(key);
				const topics =
					target.topic === null || (known && known.topics === null)
						? null
						: new Set([...(known?.topics ?? []), target.topic]);
				this.channels.set(key, { id: channel.id, topics });
				watched.add(target.peer);
				const where = target.topic === null ? '' : `, topic ${target.topic}`;
				this.logger.log(`Listening ${title}${where} (${name})`);
			} catch (error) {
				this.logger.error(
					`Cannot open channel ${name}: ${(error as Error).message}`
				);
			}
		}

		if (!this.channels.size) return;
		client.updates.watch(
			[...watched],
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
		const channel = this.channels.get(String(peer.channelId));
		if (!channel) return;
		const topic = channel.topics ? topicOf(message.replyTo) : null;
		if (topic !== null && !channel.topics?.has(topic)) return;
		const channelId = channel.id;

		const messageId = BigInt(message.id);
		const last = await this.prisma.rawMessage.findFirst({
			where: { channelId, messageId },
			orderBy: { version: 'desc' }
		});
		if (last && last.text === message.message) return;
		const reply = replyToOf(message.replyTo);
		const replyToId = reply ? BigInt(reply) : null;

		await this.prisma.rawMessage.create({
			data: {
				channelId,
				messageId,
				replyToId,
				topic,
				version: (last?.version ?? 0) + 1,
				text: message.message,
				postedAt: new Date(message.date * 1000),
				editedAt: message.editDate ? new Date(message.editDate * 1000) : null
			}
		});

		const event: MessageReceivedEvent = {
			channelId,
			messageId,
			replyToId,
			topic,
			text: message.message,
			postedAt: new Date(message.date * 1000),
			edited: edited || Boolean(last)
		};
		this.events.emit(MESSAGE_RECEIVED, event);
	}

	async sendToSelf(text: string) {
		if (!this.client) return;
		await this.client.sendMessage('me', { message: text, parseMode: 'html' });
	}

	async onApplicationShutdown() {
		await this.client?.disconnect();
	}
}
