import { Injectable, Logger } from '@nestjs/common';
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

	send(text: string) {
		return this.sendHtml(esc(text));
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
