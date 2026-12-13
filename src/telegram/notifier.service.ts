import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ALERT, type AlertEvent } from '../common/events';
import { AppConfig } from '../config/app.config';
import { esc } from '../trading/messages';
import { BotApi } from './bot.api';
import { TelegramService } from './telegram.service';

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

@Injectable()
export class NotifierService {
	private readonly logger = new Logger('Notify');

	constructor(
		private readonly config: AppConfig,
		private readonly telegram: TelegramService,
		private readonly bot: BotApi
	) {}

	private readonly alerted = new Map<string, number>();

	send(text: string) {
		return this.sendHtml(esc(text));
	}

	@OnEvent(ALERT, { async: true, promisify: true })
	onAlert(event: AlertEvent) {
		return this.alert(event.key, event.text).catch(() => undefined);
	}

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
		await this.send(text);
	}

	async sendHtml(html: string) {
		const message = paperMark(html, this.config.dryRun);
		this.logger.log(plain(message));
		if (this.bot.enabled) {
			try {
				await this.bot.notify(message);
				return;
			} catch (error) {
				this.logger.warn(`Bot notify failed: ${(error as Error).message}`);
			}
		}
		if (!this.config.telegram.notify) return;
		try {
			await this.telegram.sendToSelf(message);
		} catch (error) {
			this.logger.warn(`Telegram notify failed: ${(error as Error).message}`);
		}
	}
}
