import { Controller, Get, HttpCode, Inject, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AppConfig } from '../config/app.config';
import { EXCHANGE, type ExchangeClient } from '../exchange/exchange.types';
import { SettingsService } from '../signals/settings.service';
import { NotifierService } from '../telegram/notifier.service';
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
		@Inject(EXCHANGE) private readonly exchange: ExchangeClient,
		private readonly notifier: NotifierService
	) {}

	@Get('status')
	async status() {
		const balance = await this.exchange.balance().catch(() => null);
		const { riskByTopic, ...risk } = this.config.risk;
		return {
			paused: await this.settings.isPaused(),
			dryRun: this.config.dryRun,
			exchange: this.exchange.name,
			telegram: this.telegram.connected,
			balanceUsdt: balance?.total ?? null,
			availableUsdt: balance?.available ?? null,
			lossTodayUsd: await this.trading.lossToday(),
			risk: { ...risk, riskByTopic: Object.fromEntries(riskByTopic) }
		};
	}

	@Post('pause')
	@HttpCode(200)
	async pause() {
		const limits = await this.trading.waitingLimits();
		const note = limits.length
			? `\n⚠️ Limits already on WEEX: ${limits.join(', ')}. They can still open a trade, cancel them on WEEX if you do not want that`
			: '';
		await this.turn(
			true,
			`⏸ New trades are paused over the API, open ones are watched as before${note}`
		);
		return { paused: true };
	}

	@Post('resume')
	@HttpCode(200)
	async resume() {
		await this.turn(false, '▶️ The bot opens new trades again, over the API');
		return { paused: false };
	}

	private async turn(paused: boolean, text: string) {
		if ((await this.settings.isPaused()) === paused) return;
		await this.settings.setPaused(paused);
		await this.notifier.send(text);
	}
}
