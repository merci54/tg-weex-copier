import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { SignalsQuery } from './dto';

@ApiTags('signals')
@ApiBearerAuth()
@Controller('signals')
export class SignalsController {
	constructor(private readonly prisma: PrismaService) {}

	@Get()
	async list(@Query() query: SignalsQuery) {
		const where = {
			...(query.status ? { status: query.status } : {}),
			...(query.channelId ? { channelId: query.channelId } : {})
		};
		const [items, total] = await this.prisma.$transaction([
			this.prisma.signal.findMany({
				where,
				orderBy: { createdAt: 'desc' },
				skip: (query.page - 1) * query.limit,
				take: query.limit,
				include: { channel: { select: { title: true } }, position: true }
			}),
			this.prisma.signal.count({ where })
		]);
		return { items, total, page: query.page, limit: query.limit };
	}
}
