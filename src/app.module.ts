import './common/bigint';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './api/auth.controller';
import { ControlController } from './api/control.controller';
import { HealthController } from './api/health.controller';
import { JwtGuard } from './api/jwt.guard';
import { PositionsController } from './api/positions.controller';
import { SignalsController } from './api/signals.controller';
import { StatsController } from './api/stats.controller';
import { TradingLock } from './common/serial';
import { AppConfig } from './config/app.config';
import { AppConfigModule } from './config/config.module';
import { ExchangeModule } from './exchange/exchange.module';
import { PrismaModule } from './prisma/prisma.module';
import { SettingsService } from './signals/settings.service';
import { SignalsService } from './signals/signals.service';
import { BotService } from './telegram/bot.service';
import { TelegramModule } from './telegram/telegram.module';
import { PositionMonitor } from './trading/position.monitor';
import { TradingService } from './trading/trading.service';

@Module({
	imports: [
		AppConfigModule,
		PrismaModule,
		EventEmitterModule.forRoot(),
		JwtModule.registerAsync({
			global: true,
			inject: [AppConfig],
			useFactory: (config: AppConfig) => ({
				secret: config.jwtSecret,
				signOptions: { expiresIn: '7d' }
			})
		}),
		ExchangeModule,
		TelegramModule
	],
	controllers: [
		AuthController,
		HealthController,
		SignalsController,
		PositionsController,
		StatsController,
		ControlController
	],
	providers: [
		TradingLock,
		SettingsService,
		SignalsService,
		TradingService,
		PositionMonitor,
		BotService,
		{ provide: APP_GUARD, useClass: JwtGuard }
	]
})
export class AppModule {}
