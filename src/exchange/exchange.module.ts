import { Global, Logger, Module } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { EXCHANGE } from './exchange.types';
import { PaperExchange } from './paper.exchange';
import { WeexClient } from './weex.client';

@Global()
@Module({
	providers: [
		WeexClient,
		{
			provide: EXCHANGE,
			inject: [AppConfig, WeexClient],
			useFactory: (config: AppConfig, weex: WeexClient) => {
				const logger = new Logger('Exchange');
				if (config.dryRun) {
					logger.warn('DRY_RUN=true: orders are simulated, prices are real');
					return new PaperExchange(weex, config.risk.paperBalanceUsd);
				}
				logger.warn(`LIVE trading on ${config.weex.baseUrl}`);
				return weex;
			}
		}
	],
	exports: [EXCHANGE, WeexClient]
})
export class ExchangeModule {}
