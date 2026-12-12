import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { TelegramService } from './telegram.service';

@Injectable()
export class NotifierService {
	private readonly logger = new Logger('Notify');

	constructor(
		private readonly config: AppConfig,
		private readonly telegram: TelegramService
	) {}

	async send(text: string) {
		const prefix = this.config.dryRun ? '[PAPER] ' : '';
		this.logger.log(`${prefix}${text}`);
		if (!this.config.telegram.notify) return;
		try {
			await this.telegram.sendToSelf(`${prefix}${text}`);
		} catch (error) {
			this.logger.warn(`Telegram notify failed: ${(error as Error).message}`);
		}
	}
}
