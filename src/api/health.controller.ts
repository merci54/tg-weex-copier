import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { Public } from './public.decorator';

@ApiTags('health')
@Controller('health')
export class HealthController {
	constructor(private readonly prisma: PrismaService) {}

	@Public()
	@Get()
	async check() {
		await this.prisma.$queryRaw`SELECT 1`;
		return { ok: true };
	}
}
