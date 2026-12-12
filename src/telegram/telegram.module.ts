import { Global, Module } from '@nestjs/common';
import { NotifierService } from './notifier.service';
import { TelegramService } from './telegram.service';

@Global()
@Module({
	providers: [TelegramService, NotifierService],
	exports: [TelegramService, NotifierService]
})
export class TelegramModule {}
