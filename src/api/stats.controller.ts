import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { channelStats } from '../trading/stats';

@ApiTags('stats')
@ApiBearerAuth()
@Controller('stats')
export class StatsController {
	constructor(private readonly prisma: PrismaService) {}

	@Get('channels')
	channels() {
		return channelStats(this.prisma);
	}
}
