import {
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown,
	OnModuleDestroy
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Api, TelegramClient } from 'teleproto';
import { HTMLParser } from 'teleproto/extensions/html';
import { StringSession } from 'teleproto/sessions';
import { AppConfig } from '../config/app.config';
import {
	ALERT,
	MESSAGE_RECEIVED,
	type AlertEvent,
	type MessageReceivedEvent
} from '../common/events';
import { reason } from '../common/reason';
import { Serial } from '../common/serial';
import { within } from '../common/within';
import { PrismaService } from '../prisma/prisma.service';
import {
	type ChannelTarget,
	needsDialogs,
	parseChannel,
	replyToOf,
	topicOf
} from './channel';

const PASS_MS = 60_000;
const CONNECT_LIMIT_MS = 90_000;
const CALL_LIMIT_MS = 30_000;
const SEND_LIMIT_MS = 15_000;
const MESSAGES_LIMIT = 300;
/** Saved posts to compare with the channel on every pass */
const REREAD = 50;
/** A post the bot sees for the first time later than this is history */
const FRESH_MS = 15 * 60_000;
/** Failed passes in a row before the owner hears about it */
const FAILED_PASSES = 3;
const GOOD_PASSES = 2;
/** Passes in a row without any answer before the connection is replaced */
const DEAD_PASSES = 10;
const BAD_SESSION = 'TG_SESSION is not valid, run npm run tg:login again';

interface Wanted extends ChannelTarget {
	name: string;
}

interface Opened extends Wanted {
	channelId: number;
	/** The last saved post before live ones began to come, until it is used */
	from: bigint | null;
}

/** Telegram has answered and will refuse the same request again */
export function isRefusal(error: unknown) {
	const code = (error as { code?: unknown }).code;
	return typeof code === 'number' && code >= 400 && code < 420;
}

function troubleOf(error: unknown) {
	const { code, seconds } = error as { code?: number; seconds?: number };
	// The seconds left change every time, so each alert would look like a new one
	if (typeof seconds === 'number') return 'Telegram asks for a long pause';
	const text = reason(error);
	return code === 401 || text === 'Not a valid string' ? BAD_SESSION : text;
}

@Injectable()
export class TelegramService
	implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown
{
	private readonly logger = new Logger(TelegramService.name);
	private readonly queue = new Serial();
	private client: TelegramClient | null = null;
	selfId: string | null = null;
	private channels = new Map<
		string,
		{ id: number; topics: Set<number> | null }
	>();
	private wanted: Wanted[];
	private readonly opened: Opened[] = [];
	private readonly watched = new Set<string>();
	private readonly unwatch: (() => void)[] = [];
	private timer: NodeJS.Timeout | null = null;
	private passing = false;
	private stopping = false;
	private failed = 0;
	private good = 0;
	private silent = 0;
	/** What does not work right now */
	problems: string[] = [];
	/** Resolves after the first try to connect and read */
	ready: Promise<void> = Promise.resolve();

	constructor(
		private readonly config: AppConfig,
		private readonly prisma: PrismaService,
		private readonly events: EventEmitter2
	) {
		this.wanted = config.telegram.channels.map(name => ({
			name,
			...parseChannel(name)
		}));
	}

	get connected() {
		return Boolean(this.client?.connected) && this.opened.length > 0;
	}

	/** Never waits for Telegram: open trades must be watched without it too */
	onApplicationBootstrap() {
		const { apiId, apiHash, session } = this.config.telegram;
		if (!apiId || !apiHash || !session) {
			this.problems = ['Telegram is off, TG_SESSION is not set'];
			this.logger.warn(
				'Telegram is off: set TG_API_ID, TG_API_HASH and TG_SESSION (npm run tg:login)'
			);
			return;
		}
		if (!this.wanted.length) {
			this.problems = ['TG_CHANNELS is empty, nothing to read'];
			this.logger.warn('TG_CHANNELS is empty, nothing to read');
		}
		this.ready = this.pass();
		this.timer = setInterval(() => void this.pass(), PASS_MS);
	}

	/** Posts that come after this are read on the next start */
	onModuleDestroy() {
		this.stopping = true;
		if (this.timer) clearInterval(this.timer);
		for (const stop of this.unwatch) stop();
	}

	async onApplicationShutdown() {
		await within(5000, this.client?.disconnect() ?? Promise.resolve()).catch(
			error => this.logger.warn(`Telegram disconnect: ${reason(error)}`)
		);
	}

	/** Connects, opens the channels and reads what was missed, every minute */
	private async pass() {
		if (this.passing || this.stopping) return;
		this.passing = true;
		try {
			const client = await this.connect();
			const closed = await this.open(client);
			const unread = await this.readAgain(client);
			const answered = unread.length < this.opened.length;
			this.silent = answered ? 0 : this.silent + 1;
			if (this.wanted.length || this.opened.length) this.problems = closed;
			this.report([...closed, ...unread]);
		} catch (error) {
			this.problems = [`Telegram: ${troubleOf(error)}`];
			this.report(this.problems);
			this.silent++;
		} finally {
			this.passing = false;
		}
		if (this.client && this.silent >= DEAD_PASSES) this.startOver();
	}

	/** The next pass connects anew and reads what was missed */
	private startOver() {
		this.logger.warn('No answer for long, connecting to Telegram anew');
		for (const stop of this.unwatch.splice(0)) stop();
		this.wanted.push(...this.opened.splice(0));
		this.watched.clear();
		this.channels.clear();
		void this.client?.destroy().catch(() => undefined);
		this.client = null;
		this.silent = 0;
	}

	/** One failed pass is normal, several in a row mean the bot is deaf */
	private report(troubles: string[]) {
		if (!troubles.length) {
			if (this.failed >= FAILED_PASSES) {
				if (++this.good < GOOD_PASSES) return;
				this.alert('✅ The channel is read again', true);
			}
			this.failed = 0;
			return;
		}
		this.good = 0;
		const text = troubles.join('; ');
		this.logger.error(text);
		if (++this.failed < FAILED_PASSES) return;
		this.alert(`❌ The bot may miss posts of the channel. ${text}`);
	}

	private alert(text: string, over = false) {
		const event: AlertEvent = { key: 'telegram', text, over };
		this.events.emit(ALERT, event);
	}

	private createClient() {
		const { apiId, apiHash, session } = this.config.telegram;
		return new TelegramClient(new StringSession(session), apiId, apiHash, {
			connectionRetries: 5,
			catchUp: false
		});
	}

	private async connect() {
		if (this.client) {
			if (this.client.connected === false) throw new Error('no connection');
			return this.client;
		}
		const client = this.createClient();
		try {
			await within(CONNECT_LIMIT_MS, client.connect());
			await within(CALL_LIMIT_MS, client.invoke(new Api.updates.GetState()));
			this.selfId = String((await within(CALL_LIMIT_MS, client.getMe())).id);
		} catch (error) {
			void client.destroy().catch(() => undefined);
			throw error;
		}
		client.updates.catch(error =>
			this.logger.warn(`Telegram updates: ${reason(error)}`)
		);
		this.client = client;
		return client;
	}

	/** Channels that fail stay wanted and are tried again on the next pass */
	private async open(client: TelegramClient) {
		if (!this.wanted.length) return [];
		if (needsDialogs(this.wanted)) {
			await within(CONNECT_LIMIT_MS, client.getDialogs({ limit: 500 }));
		}
		const failed: Wanted[] = [];
		const troubles: string[] = [];
		for (const item of this.wanted) {
			try {
				await this.openOne(client, item);
			} catch (error) {
				failed.push(item);
				troubles.push(`Cannot open ${item.name}: ${troubleOf(error)}`);
			}
		}
		this.wanted = failed;
		return troubles;
	}

	private async openOne(client: TelegramClient, wanted: Wanted) {
		const { peer, topic, name } = wanted;
		const entity = await within(CALL_LIMIT_MS, client.getEntity(peer));
		const key = String(entity.id);
		const tgId = BigInt(key);
		const title = 'title' in entity ? String(entity.title) : name;
		const username =
			'username' in entity && entity.username ? String(entity.username) : null;
		const channel = await this.prisma.channel.upsert({
			where: { tgId },
			update: { title, username },
			create: { tgId, title, username }
		});
		const from = await this.lastSaved(channel.id, topic);
		this.opened.push({ ...wanted, channelId: channel.id, from });
		const known = this.channels.get(key);
		const all = topic === null || (known && known.topics === null);
		this.channels.set(key, {
			id: channel.id,
			topics: all ? null : new Set([...(known?.topics ?? []), topic!])
		});
		if (!this.watched.has(key)) {
			this.watched.add(key);
			this.unwatch.push(
				client.updates.watch([peer], update => this.onUpdate(update), {
					events: ['newChannelMessage', 'editChannelMessage']
				})
			);
		}
		this.logger.log(
			`Listening ${title}${topic === null ? '' : `, topic ${topic}`} (${name})`
		);
	}

	/** A topic without posts starts after the last post of the channel */
	private async lastSaved(channelId: number, topic: number | null) {
		const newest = (where: { channelId: number; topic?: number | null }) =>
			this.prisma.rawMessage.findFirst({
				where,
				orderBy: { messageId: 'desc' }
			});
		const last =
			(await newest({ channelId, topic })) ?? (await newest({ channelId }));
		return last?.messageId ?? null;
	}

	private async onUpdate(
		update: Api.UpdateNewChannelMessage | Api.UpdateEditChannelMessage
	) {
		try {
			await this.queue.run(() =>
				this.handle(
					update.message,
					update.className === 'UpdateEditChannelMessage'
				)
			);
		} catch (error) {
			this.logger.error(`A post is not saved: ${reason(error)}`);
			this.alert(
				`⚠️ A post of the channel is not saved, the bot will read it again in a minute: ${reason(error)}`
			);
		}
	}

	private async handle(message: Api.TypeMessage, edited: boolean) {
		if (this.stopping) return;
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
		// A later edit can come live while a pass still waits for its answer
		const editedAt = message.editDate
			? new Date(message.editDate * 1000)
			: null;
		if (last?.editedAt && (!editedAt || editedAt < last.editedAt)) return;
		const reply = replyToOf(message.replyTo);
		const post = {
			channelId,
			messageId,
			replyToId: reply ? BigInt(reply) : null,
			topic,
			text: message.message,
			postedAt: new Date(message.date * 1000),
			editedAt
		};
		const saved = await this.prisma.rawMessage
			.create({ data: { ...post, version: (last?.version ?? 0) + 1 } })
			.catch(error => {
				if ((error as { code?: string }).code === 'P2002') return null;
				throw error;
			});
		if (!saved) return;

		const fresh = Date.now() - post.postedAt.getTime() < FRESH_MS;
		const event: MessageReceivedEvent = {
			...post,
			rawId: saved.id,
			previous: last?.text ?? null,
			// The bot can miss the first version, then a fresh post is still new
			edited: Boolean(last) || (edited && !fresh)
		};
		this.events.emit(MESSAGE_RECEIVED, event);
	}

	/** Reads the newest posts again: live updates can lose a post or an edit */
	private async readAgain(client: TelegramClient) {
		const troubles: string[] = [];
		for (const target of this.opened) {
			try {
				await this.readTarget(client, target);
			} catch (error) {
				const where = target.topic === null ? '' : ` topic ${target.topic}`;
				troubles.push(
					`Cannot read${where || ` ${target.name}`}: ${troubleOf(error)}`
				);
			}
		}
		return troubles;
	}

	private async readTarget(client: TelegramClient, target: Opened) {
		const { channelId, topic, peer } = target;
		const saved = await this.prisma.rawMessage.findMany({
			where: { channelId, topic },
			orderBy: { messageId: 'desc' },
			take: REREAD
		});
		const last =
			target.from ??
			saved[0]?.messageId ??
			(await this.lastSaved(channelId, topic));
		if (last === null) return;
		const oldest = saved.at(-1)?.messageId;
		const after = oldest && oldest <= last ? oldest - 1n : last;

		const messages = await within(
			CALL_LIMIT_MS,
			client.getMessages(peer, {
				minId: Number(after),
				limit: MESSAGES_LIMIT,
				...(topic && topic !== 1 ? { replyTo: topic } : {})
			})
		);
		const texts = new Map<number, string>();
		for (const row of [...saved].sort((a, b) => a.version - b.version)) {
			texts.set(Number(row.messageId), row.text);
		}
		const missed = messages
			.filter(message => {
				if (!message.message) return false;
				const known = texts.get(message.id);
				if (known !== undefined) return known !== message.message;
				const age = Date.now() - message.date * 1000;
				return message.id > last || age < FRESH_MS;
			})
			.sort((a, b) => a.id - b.id);
		if (missed.length) {
			this.logger.log(
				`Caught up ${missed.length} posts${topic ? ` of topic ${topic}` : ''}`
			);
		}
		for (const message of missed) {
			await this.queue.run(() => this.handle(message, false));
		}
		const ids = messages.map(message => message.id);
		if (messages.length >= MESSAGES_LIMIT && Math.min(...ids) > last) {
			this.alert(
				`⚠️ Missed more than ${MESSAGES_LIMIT} posts${topic ? ` in topic ${topic}` : ''}, older ones were skipped. Check the channel by hand`
			);
		}
		// Without own posts the start would move to the last post of the channel
		if (saved.length) target.from = null;
	}

	/** A second way to the owner, for when the bot cannot write */
	async sendToOwner(html: string) {
		const client = this.client;
		if (!client) throw new Error('not connected');
		const [message, entities] = HTMLParser.parse(html);
		// Without a limit of its own the client keeps every try and sends them all later
		const send = (peer: Api.TypeEntityLike) =>
			client.invoke(
				new Api.messages.SendMessage({
					peer,
					message,
					entities,
					noWebpage: true
				}),
				undefined,
				{ timeout: SEND_LIMIT_MS }
			);
		const owner = this.config.bot.ownerId;
		if (owner && owner !== this.selfId) {
			try {
				await send(Number(owner));
				return;
			} catch (error) {
				if (!isRefusal(error)) throw error;
				this.logger.warn(`Cannot write to the owner: ${reason(error)}`);
			}
		}
		await send(new Api.InputPeerSelf());
	}
}
