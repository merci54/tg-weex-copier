import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AppConfig } from '../config/app.config';
import { PrismaService } from '../prisma/prisma.service';
import { channelStats } from '../trading/stats';

@ApiTags('stats')
@ApiBearerAuth()
@Controller('stats')
export class StatsController {
	constructor(
		private readonly prisma: PrismaService,
		private readonly config: AppConfig
	) {}

	@Get('channels')
	channels() {
		return channelStats(this.prisma, this.config.dryRun);
	}
}
