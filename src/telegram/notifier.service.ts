import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { BotApi } from './bot.api';
import { TelegramService } from './telegram.service';

@Injectable()
export class NotifierService {
	private readonly logger = new Logger('Notify');

	constructor(
		private readonly config: AppConfig,
		private readonly telegram: TelegramService,
		private readonly bot: BotApi
	) {}

	async send(text: string) {
		const message = `${this.config.dryRun ? '[БУМАГА] ' : ''}${text}`;
		this.logger.log(message);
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
