import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

@Injectable()
export class PrismaService
	extends PrismaClient
	implements OnApplicationShutdown
{
	constructor() {
		// Without limits one frozen query would stop the watch of open trades
		super({
			errorFormat: 'minimal',
			adapter: new PrismaPg({
				connectionString: process.env.DATABASE_URL,
				connectionTimeoutMillis: 5000,
				query_timeout: 15_000,
				statement_timeout: 15_000,
				lock_timeout: 10_000
			})
		});
	}

	async onApplicationShutdown() {
		await this.$disconnect();
	}
}
