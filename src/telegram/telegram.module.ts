import { Global, Module } from '@nestjs/common';
import { BotApi } from './bot.api';
import { NotifierService } from './notifier.service';
import { TelegramService } from './telegram.service';

@Global()
@Module({
	providers: [TelegramService, BotApi, NotifierService],
	exports: [TelegramService, BotApi, NotifierService]
})
export class TelegramModule {}
