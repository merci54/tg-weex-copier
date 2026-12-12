import { Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AppConfig } from '../config/app.config';
import { EXCHANGE, type ExchangeClient } from '../exchange/exchange.types';
import { SettingsService } from '../signals/settings.service';
import { TelegramService } from '../telegram/telegram.service';
import { TradingService } from '../trading/trading.service';

@ApiTags('control')
@ApiBearerAuth()
@Controller('control')
export class ControlController {
	constructor(
		private readonly config: AppConfig,
		private readonly settings: SettingsService,
		private readonly telegram: TelegramService,
		private readonly trading: TradingService,
		@Inject(EXCHANGE) private readonly exchange: ExchangeClient
	) {}

	@Get('status')
	async status() {
		return {
			paused: await this.settings.isPaused(),
			dryRun: this.config.dryRun,
			exchange: this.exchange.name,
			telegram: this.telegram.connected,
			balanceUsdt: await this.exchange.availableUsdt().catch(() => null),
			lossTodayUsd: await this.trading.lossToday(),
			risk: this.config.risk
		};
	}

	@Post('pause')
	@HttpCode(200)
	async pause() {
		await this.settings.setPaused(true);
		return { paused: true };
	}

	@Post('resume')
	@HttpCode(200)
	async resume() {
		await this.settings.setPaused(false);
		return { paused: false };
	}
}
