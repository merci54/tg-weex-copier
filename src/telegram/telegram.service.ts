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
import {
	ALERT,
	MESSAGE_RECEIVED,
	type AlertEvent,
	type MessageReceivedEvent
} from '../common/events';
import { PrismaService } from '../prisma/prisma.service';
import { needsDialogs, parseChannel, replyToOf, topicOf } from './channel';

const CATCH_UP_LIMIT = 300;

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
	private targets: {
		peer: string | number;
		topic: number | null;
		channelId: number;
	}[] = [];
	private catchUpTimer: NodeJS.Timeout | null = null;
	readonly problems: string[] = [];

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
			this.problems.push('Telegram is off, TG_SESSION is not set');
			this.logger.warn(
				'Telegram is off: set TG_API_ID, TG_API_HASH and TG_SESSION (npm run tg:login)'
			);
			return;
		}
		if (!channels.length) {
			this.problems.push('TG_CHANNELS is empty, nothing to read');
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
			this.problems.push('TG_SESSION is not valid, run npm run tg:login again');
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
				this.targets.push({
					peer: target.peer,
					topic: target.topic,
					channelId: channel.id
				});
				const where = target.topic === null ? '' : `, topic ${target.topic}`;
				this.logger.log(`Listening ${title}${where} (${name})`);
			} catch (error) {
				const text = `Cannot open channel ${name}: ${(error as Error).message}`;
				this.problems.push(text);
				this.logger.error(text);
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
				try {
					await this.handle(
						update.message,
						update.className === 'UpdateEditChannelMessage'
					);
				} catch (error) {
					const text = (error as Error).message;
					this.logger.error(`message failed: ${text}`);
					this.alert(
						'telegram',
						`❌ Could not save a channel message: ${text}`
					);
				}
			},
			{ events: ['newChannelMessage', 'editChannelMessage'] }
		);
		client.updates.catch(error => {
			this.logger.error(`update failed: ${error.message}`);
			this.alert('telegram', `❌ Telegram updates failed: ${error.message}`);
		});
		await this.catchUp();
		this.catchUpTimer = setInterval(() => void this.catchUp(), 5 * 60_000);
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

		const saved = await this.prisma.rawMessage
			.create({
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
			})
			.catch(error => {
				if ((error as { code?: string }).code === 'P2002') return null;
				throw error;
			});
		if (!saved) return;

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

	private alert(key: string, text: string) {
		const event: AlertEvent = { key, text };
		this.events.emit(ALERT, event);
	}

	async catchUp() {
		const client = this.client;
		if (!client) return;
		try {
			for (const target of this.targets) {
				const own = target.topic !== null && target.topic !== 1;
				const last =
					(own
						? await this.prisma.rawMessage.findFirst({
								where: { channelId: target.channelId, topic: target.topic },
								orderBy: { messageId: 'desc' }
							})
						: null) ??
					(await this.prisma.rawMessage.findFirst({
						where: { channelId: target.channelId },
						orderBy: { messageId: 'desc' }
					}));
				if (!last) continue;
				const messages = await client.getMessages(target.peer, {
					minId: Number(last.messageId),
					limit: CATCH_UP_LIMIT,
					...(target.topic && target.topic !== 1
						? { replyTo: target.topic }
						: {})
				});
				const fresh = messages
					.filter(message => message.id > Number(last.messageId))
					.sort((a, b) => a.id - b.id);
				if (fresh.length) {
					this.logger.log(`Caught up ${fresh.length} missed messages`);
				}
				if (messages.length >= CATCH_UP_LIMIT) {
					this.alert(
						'catch up',
						`⚠️ Missed more than ${CATCH_UP_LIMIT} messages${target.topic ? ` in topic ${target.topic}` : ''}, older ones were skipped. Check the channel by hand`
					);
				}
				for (const message of fresh) await this.handle(message, false);
			}
		} catch (error) {
			const text = (error as Error).message;
			this.logger.error(`catch up failed: ${text}`);
			this.alert(
				'telegram',
				`❌ Could not read the channel, the bot may be deaf: ${text}`
			);
		}
	}

	async onApplicationShutdown() {
		if (this.catchUpTimer) clearInterval(this.catchUpTimer);
		await this.client?.disconnect();
	}
}
