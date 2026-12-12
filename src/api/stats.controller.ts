import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';

interface ChannelStats {
	id: number;
	title: string;
	signals: number;
	skipped: number;
	closed: number;
	wins: number;
	pnl_usd: number;
	avg_r: number;
}

@ApiTags('stats')
@ApiBearerAuth()
@Controller('stats')
export class StatsController {
	constructor(private readonly prisma: PrismaService) {}

	@Get('channels')
	async channels() {
		const rows = await this.prisma.$queryRaw<ChannelStats[]>`
			SELECT
				c.id,
				c.title,
				count(s.id)::int AS signals,
				count(s.id) FILTER (WHERE s.status = 'SKIPPED')::int AS skipped,
				count(p.id) FILTER (WHERE p.status = 'CLOSED')::int AS closed,
				count(p.id) FILTER (WHERE p.status = 'CLOSED' AND p.pnl_usd > 0)::int AS wins,
				coalesce(sum(p.pnl_usd), 0)::float AS pnl_usd,
				coalesce(avg(p.result_r) FILTER (WHERE p.status = 'CLOSED'), 0)::float AS avg_r
			FROM channels c
			LEFT JOIN signals s ON s.channel_id = c.id
			LEFT JOIN positions p ON p.signal_id = s.id
			GROUP BY c.id
			ORDER BY pnl_usd DESC
		`;
		return rows.map(row => ({
			...row,
			winRate: row.closed ? Number((row.wins / row.closed).toFixed(2)) : 0
		}));
	}
}
