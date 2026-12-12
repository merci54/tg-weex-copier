import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function setupApp(app: INestApplication) {
	app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
	app.enableShutdownHooks();
	const document = SwaggerModule.createDocument(
		app,
		new DocumentBuilder()
			.setTitle('TG → WEEX copier')
			.setDescription('Signals from Telegram channels copied to WEEX futures')
			.setVersion('1.0')
			.addBearerAuth()
			.build()
	);
	SwaggerModule.setup('docs', app, document);
	return app;
}
