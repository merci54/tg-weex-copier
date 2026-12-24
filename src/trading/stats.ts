import type { PrismaService } from '../prisma/prisma.service';

export interface ChannelStats {
	id: number;
	title: string;
	topic: number | null;
	signals: number;
	skipped: number;
	closed: number;
	wins: number;
	pnl_usd: number;
	avg_r: number;
	winRate: number;
}

export interface Trade {
	pnl: number;
	r: number;
}

export function summarize(trades: Trade[]) {
	const wins = trades.filter(trade => trade.pnl > 0).length;
	const pnl = trades.reduce((sum, trade) => sum + trade.pnl, 0);
	const totalR = trades.reduce((sum, trade) => sum + trade.r, 0);
	return {
		closed: trades.length,
		wins,
		losses: trades.length - wins,
		winRate: trades.length ? wins / trades.length : 0,
		pnl,
		avgR: trades.length ? totalR / trades.length : 0,
		best: trades.length ? Math.max(...trades.map(trade => trade.pnl)) : 0,
		worst: trades.length ? Math.min(...trades.map(trade => trade.pnl)) : 0
	};
}

export type Summary = ReturnType<typeof summarize>;

export async function periodStats(
	prisma: PrismaService,
	since: Date | null,
	dryRun: boolean
) {
	const rows = await prisma.position.findMany({
		where: {
			status: 'CLOSED',
			dryRun,
			...(since ? { closedAt: { gte: since } } : {})
		},
		select: { pnlUsd: true, resultR: true }
	});
	return summarize(
		rows.map(row => ({
			pnl: Number(row.pnlUsd ?? 0),
			r: Number(row.resultR ?? 0)
		}))
	);
}

export async function channelStats(prisma: PrismaService, dryRun: boolean) {
	const rows = await prisma.$queryRaw<Omit<ChannelStats, 'winRate'>[]>`
		SELECT
			c.id,
			c.title,
			s.topic,
			count(s.id)::int AS signals,
			count(s.id) FILTER (WHERE s.status = 'SKIPPED')::int AS skipped,
			count(p.id) FILTER (WHERE p.status = 'CLOSED')::int AS closed,
			count(p.id) FILTER (WHERE p.status = 'CLOSED' AND p.pnl_usd > 0)::int AS wins,
			coalesce(sum(p.pnl_usd) FILTER (WHERE p.status = 'CLOSED'), 0)::float AS pnl_usd,
			coalesce(avg(p.result_r) FILTER (WHERE p.status = 'CLOSED'), 0)::float AS avg_r
		FROM channels c
		LEFT JOIN signals s ON s.channel_id = c.id
		LEFT JOIN positions p ON p.signal_id = s.id AND p.dry_run = ${dryRun}
		GROUP BY c.id, s.topic
		ORDER BY pnl_usd DESC
	`;
	return rows.map(row => ({
		...row,
		winRate: row.closed ? Number((row.wins / row.closed).toFixed(2)) : 0
	}));
}
