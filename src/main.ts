import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './config/app.config';
import { setupApp } from './setup';
import { NotifierService } from './telegram/notifier.service';
import { TelegramService } from './telegram/telegram.service';

async function rawAlert(text: string) {
	const token = process.env.TG_BOT_TOKEN;
	const chat = process.env.TG_BOT_OWNER_ID;
	if (!token || !chat) return;
	await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ chat_id: chat, text }),
		signal: AbortSignal.timeout(10000)
	}).catch(() => undefined);
}

async function bootstrap() {
	const app = setupApp(await NestFactory.create(AppModule));
	const config = app.get(AppConfig);
	const notifier = app.get(NotifierService);
	process.on('unhandledRejection', error => {
		Logger.error(`Unhandled: ${String(error)}`, 'Process');
		void notifier.alert('process', `❌ Unexpected error: ${String(error)}`);
	});
	await app.listen(config.port, config.host);
	Logger.log(
		`API on http://localhost:${config.port}, docs on /docs`,
		'Bootstrap'
	);
	const problems = app.get(TelegramService).problems;
	await notifier.send(
		[
			config.dryRun ? '🔄 Bot started' : '🔄 Bot started, LIVE trading',
			...problems.map(problem => `⚠️ ${problem}`)
		].join('\n')
	);
}

bootstrap().catch(async error => {
	Logger.error(`Start failed: ${(error as Error).stack}`, 'Bootstrap');
	await rawAlert(`❌ Bot could not start: ${(error as Error).message}`);
	process.exit(1);
});
