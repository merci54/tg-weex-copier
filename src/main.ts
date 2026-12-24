import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { reason } from './common/reason';
import { within } from './common/within';
import { AppConfig } from './config/app.config';
import { EXCHANGE, type ExchangeClient } from './exchange/exchange.types';
import { PrismaService } from './prisma/prisma.service';
import { setupApp } from './setup';
import { SettingsService } from './signals/settings.service';
import { unreadTopics } from './telegram/channel';
import { NotifierService } from './telegram/notifier.service';
import { forgetStartAlert, sendStartAlert } from './telegram/start.alert';
import { TelegramService } from './telegram/telegram.service';
import { startMessage } from './trading/messages';
import { ACTIVE_STATUSES } from './trading/trading.constants';

const START_LIMIT_MS = 60_000;

async function bootstrap() {
	// Otherwise Nest exits by itself and the owner never hears why
	const app = setupApp(
		await NestFactory.create(AppModule, { abortOnError: false })
	);
	const config = app.get(AppConfig);
	const notifier = app.get(NotifierService);
	const telegram = app.get(TelegramService);
	process.on('unhandledRejection', error => {
		Logger.error(`Unhandled: ${reason(error)}`, 'Process');
		void notifier.alert('process', `❌ Unexpected error: ${reason(error)}`);
	});
	await app.init();

	const problems: string[] = [];
	try {
		await app.listen(config.port, config.host);
		Logger.log(
			`API on http://localhost:${config.port}, docs on /docs`,
			'Bootstrap'
		);
	} catch (error) {
		// Trades are watched without the API too, for example on a busy port
		Logger.error(`API is off: ${reason(error)}`, 'Bootstrap');
		problems.push(`API is off: ${reason(error)}`);
	}

	await within(START_LIMIT_MS, telegram.ready).catch(() =>
		problems.push('Telegram does not answer yet, the bot keeps trying')
	);
	for (const topic of unreadTopics(
		config.telegram.channels,
		config.risk.riskByTopic
	)) {
		problems.push(
			`RISK_BY_TOPIC has topic ${topic}, but TG_CHANNELS does not name it or reads the whole forum too, so its risk is not used`
		);
	}
	for (const key of config.zeroLimits) {
		problems.push(`${key} is 0, so the bot opens no new trades`);
	}
	const exchange = app.get<ExchangeClient>(EXCHANGE);
	const balance = await exchange.balance().catch(error => {
		problems.push(`The balance can not be read: ${reason(error)}`);
		return null;
	});
	// Loads the coins of WEEX, so the first signal does not wait for them
	await exchange.symbolInfo('BTCUSDT').catch(error => {
		problems.push(`The coins of WEEX can not be read: ${reason(error)}`);
	});
	const active = await app.get(PrismaService).position.findMany({
		where: { status: { in: ACTIVE_STATUSES } },
		orderBy: { id: 'asc' }
	});
	forgetStartAlert();
	await notifier.send(
		startMessage({
			dryRun: config.dryRun,
			paused: await app.get(SettingsService).isPaused(),
			risk: config.risk,
			open: active.filter(item => item.dryRun === config.dryRun),
			unwatched: active.filter(item => item.dryRun !== config.dryRun),
			balance: balance && balance.total,
			problems: [...problems, ...telegram.problems]
		})
	);
}

bootstrap().catch(async error => {
	Logger.error(`Start failed: ${(error as Error).stack}`, 'Bootstrap');
	await sendStartAlert(`❌ Bot could not start: ${reason(error)}`);
	process.exit(1);
});
