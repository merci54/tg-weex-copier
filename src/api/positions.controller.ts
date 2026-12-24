import {
	Controller,
	Get,
	HttpCode,
	Param,
	ParseIntPipe,
	Post,
	Query
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { TradingLock } from '../common/serial';
import { PrismaService } from '../prisma/prisma.service';
import { TradingService } from '../trading/trading.service';
import { PositionsQuery } from './dto';

@ApiTags('positions')
@ApiBearerAuth()
@Controller('positions')
export class PositionsController {
	constructor(
		private readonly prisma: PrismaService,
		private readonly trading: TradingService,
		private readonly lock: TradingLock
	) {}

	@Get()
	async list(@Query() query: PositionsQuery) {
		const where = query.status ? { status: query.status } : {};
		const [items, total] = await this.prisma.$transaction([
			this.prisma.position.findMany({
				where,
				orderBy: { createdAt: 'desc' },
				skip: (query.page - 1) * query.limit,
				take: query.limit,
				include: { orders: true }
			}),
			this.prisma.position.count({ where })
		]);
		return { items, total, page: query.page, limit: query.limit };
	}

	@Post(':id/close')
	@HttpCode(200)
	async close(@Param('id', ParseIntPipe) id: number) {
		const result = await this.lock.run(() =>
			this.trading.close(id, 'closed from API')
		);
		return { ok: true, result };
	}

	@Post(':id/breakeven')
	@HttpCode(200)
	async breakeven(@Param('id', ParseIntPipe) id: number) {
		const result = await this.lock.run(() =>
			this.trading.moveStopToBreakeven(id)
		);
		return { ok: true, result };
	}
}
