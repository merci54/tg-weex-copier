import { BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ALERT, type AlertEvent } from '../common/events';
import { reason } from '../common/reason';
import { Serial } from '../common/serial';
import { within } from '../common/within';
import { AppConfig } from '../config/app.config';
import { esc } from '../trading/messages';
import { BotApi, BotError, chunks } from './bot.api';
import { isRefusal, TelegramService } from './telegram.service';

export function paperMark(html: string, dryRun: boolean) {
	if (!dryRun) return html;
	const end = html.indexOf('\n');
	return end === -1
		? `${html} · <i>paper</i>`
		: `${html.slice(0, end)} · <i>paper</i>${html.slice(end)}`;
}

function plain(html: string) {
	return html
		.replace(/<[^>]+>/g, '')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');
}

/** A price in a late message may be old */
function markLate(html: string, from: number) {
	const minutes = Math.floor((Date.now() - from) / 60_000);
	if (minutes < 1) return html;
	return `${html}\n\n⏱ <i>This message is ${minutes} min late</i>`;
}

/** The Bot API is down for up to three minutes almost every night */
const PAUSES_MS = [2000, 5000, 15_000, 30_000, 60_000, 60_000];
/** Between two tries when both ways are down */
const EVERY_MS = 60_000;
const SHUTDOWN_LIMIT_MS = 10_000;
const MAX_WAITING = 200;

type Outcome = 'sent' | 'refused' | 'failed';

/** Sends in the background, so a slow Telegram never holds up trading */
@Injectable()
export class NotifierService implements BeforeApplicationShutdown {
	private readonly logger = new Logger('Notify');
	private readonly alerted = new Map<string, number>();
	private readonly queue = new Serial();
	private waiting = 0;
	private botDown = false;
	private closing = false;
	private wake: (() => void) | null = null;

	constructor(
		private readonly config: AppConfig,
		private readonly telegram: TelegramService,
		private readonly bot: BotApi
	) {}

	async send(text: string) {
		this.push(esc(text));
	}

	async sendHtml(html: string) {
		this.push(html);
	}

	@OnEvent(ALERT)
	onAlert(event: AlertEvent) {
		return event.over
			? this.recovered(event.key, event.text)
			: this.alert(event.key, event.text);
	}

	/** The same alert is sent again only after a while */
	async alert(key: string, text: string, everyMs = 30 * 60_000) {
		const id = `${key}|${text}`;
		const last = this.alerted.get(id) ?? 0;
		if (Date.now() - last < everyMs) {
			this.logger.warn(text);
			return;
		}
		this.alerted.set(id, Date.now());
		if (this.alerted.size > 500) {
			const oldest = this.alerted.keys().next().value;
			if (oldest) this.alerted.delete(oldest);
		}
		this.push(esc(text), () => this.alerted.delete(id));
	}

	/** The trouble is over, so the same alert is news again */
	async recovered(key: string, text: string) {
		for (const id of this.alerted.keys()) {
			if (id.startsWith(`${key}|`)) this.alerted.delete(id);
		}
		this.push(esc(text));
	}

	async beforeApplicationShutdown() {
		this.closing = true;
		this.wake?.();
		await within(SHUTDOWN_LIMIT_MS, this.queue.idle()).catch(error =>
			this.logger.warn(`Messages not sent: ${reason(error)}`)
		);
	}

	private push(html: string, onLost?: () => void) {
		const message = paperMark(html, this.config.dryRun);
		this.logger.log(plain(message));
		if (this.waiting >= MAX_WAITING) {
			this.logger.error('Too many messages are waiting, this one is dropped');
			onLost?.();
			return;
		}
		this.waiting++;
		const from = Date.now();
		void this.queue.run(async () => {
			let lost = false;
			for (const part of chunks(message)) {
				if (!(await this.deliver(part, from))) lost = true;
			}
			this.waiting--;
			if (lost) onLost?.();
		});
	}

	/** Goes on until Telegram takes the message or refuses it both ways */
	private async deliver(message: string, from: number) {
		for (;;) {
			const byBot = await this.sendByBot(message, from);
			if (byBot === 'sent') return true;
			const byAccount = await this.sendByAccount(message, from);
			if (byAccount === 'sent') return true;
			if (byBot === 'refused' && byAccount === 'refused') {
				this.logger.error('Telegram refuses this message, it is dropped');
				return false;
			}
			if (this.closing) return false;
			await this.pause(EVERY_MS);
		}
	}

	private async sendByBot(message: string, from: number): Promise<Outcome> {
		if (!this.bot.enabled) return 'refused';
		const pauses = this.botDown ? [] : PAUSES_MS;
		for (const pause of [0, ...pauses]) {
			if (pause && this.closing) break;
			if (pause) await this.pause(pause);
			try {
				await this.bot.notify(markLate(message, from));
				this.botDown = false;
				return 'sent';
			} catch (error) {
				this.logger.warn(`Bot notify failed: ${reason(error)}`);
				if (!(error instanceof BotError)) continue;
				if (error.final) return 'refused';
				if (error.retryAfterMs && !this.closing) {
					await this.pause(error.retryAfterMs);
				}
			}
		}
		this.botDown = true;
		return 'failed';
	}

	private async sendByAccount(message: string, from: number): Promise<Outcome> {
		if (!this.config.telegram.notify) return 'refused';
		try {
			await this.telegram.sendToOwner(markLate(message, from));
			return 'sent';
		} catch (error) {
			this.logger.warn(`Telegram notify failed: ${reason(error)}`);
			return isRefusal(error) ? 'refused' : 'failed';
		}
	}

	/** Shutdown does not wait for a pause to end */
	private pause(ms: number) {
		return new Promise<void>(resolve => {
			const timer = setTimeout(resolve, ms);
			this.wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
	}
}
