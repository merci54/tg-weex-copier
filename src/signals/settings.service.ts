import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SettingsService {
	constructor(private readonly prisma: PrismaService) {}

	async get(key: string) {
		const row = await this.prisma.setting.findUnique({ where: { key } });
		return row?.value ?? null;
	}

	async set(key: string, value: string) {
		await this.prisma.setting.upsert({
			where: { key },
			update: { value },
			create: { key, value }
		});
	}

	async isPaused() {
		return (await this.get('paused')) === 'true';
	}

	async setPaused(paused: boolean) {
		await this.set('paused', String(paused));
	}
}
