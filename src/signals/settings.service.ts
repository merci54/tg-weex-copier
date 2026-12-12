import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SettingsService {
	constructor(private readonly prisma: PrismaService) {}

	async isPaused() {
		const row = await this.prisma.setting.findUnique({
			where: { key: 'paused' }
		});
		return row?.value === 'true';
	}

	async setPaused(paused: boolean) {
		await this.prisma.setting.upsert({
			where: { key: 'paused' },
			update: { value: String(paused) },
			create: { key: 'paused', value: String(paused) }
		});
	}
}
