import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfig } from './config/app.config';
import { setupApp } from './setup';

async function bootstrap() {
	const app = setupApp(await NestFactory.create(AppModule));
	const config = app.get(AppConfig);
	await app.listen(config.port, config.host);
	Logger.log(
		`API on http://localhost:${config.port}, docs on /docs`,
		'Bootstrap'
	);
}

void bootstrap();
