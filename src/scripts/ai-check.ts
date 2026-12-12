import 'dotenv/config';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { combine } from '../ai/ai.result';
import { ClaudeReader } from '../ai/claude.reader';
import { parseMessage } from '../parser/signal.parser';
import type { ParseResult } from '../parser/signal.types';

interface Item {
	id: number;
	date: string;
	replyTo: number | null;
	text: string;
}

function short(result: ParseResult) {
	if (result.kind === 'signal') {
		return `${result.side} ${result.symbol} entry=${result.entry ?? 'market'} stop=${result.stop} tp=${result.targets.join(',')}`;
	}
	if (result.kind === 'update') {
		return `${result.action} ${result.symbol ?? ''} ${result.price ?? ''}${result.all ? ' all' : ''}`.trim();
	}
	return `none (${result.reason})`;
}

async function main() {
	const reader = new ClaudeReader(
		process.env.ANTHROPIC_API_KEY ?? '',
		process.env.AI_MODEL || 'claude-opus-5-5'
	);
	if (!reader.enabled) {
		console.error('Set ANTHROPIC_API_KEY in .env');
		process.exit(1);
	}
	const only = process.argv[2];
	const files = readdirSync('fixtures').filter(
		name =>
			name.endsWith('.json') &&
			!name.startsWith('ai-') &&
			(!only || name.includes(only))
	);
	const report: object[] = [];
	const counts = { same: 0, aiOnly: 0, vetoed: 0, conflict: 0, failed: 0 };

	for (const file of files) {
		const items: Item[] = JSON.parse(
			readFileSync(join('fixtures', file), 'utf8')
		);
		const byId = new Map(items.map(item => [item.id, item]));
		console.log(`\n=== ${file}: ${items.length} posts`);
		const posts = items.filter(item => item.text?.trim());
		const answers: (ParseResult | string | null)[] = new Array(posts.length);
		let next = 0;
		await Promise.all(
			Array.from({ length: 5 }, async () => {
				while (next < posts.length) {
					const index = next++;
					const item = posts[index];
					try {
						answers[index] = await reader.read(
							item.text,
							item.replyTo ? (byId.get(item.replyTo)?.text ?? null) : null
						);
					} catch (caught) {
						answers[index] = (caught as Error).message;
					}
				}
			})
		);
		posts.forEach((item, index) => {
			const answer = answers[index];
			const ai = typeof answer === 'string' ? null : answer;
			const parsed = parseMessage(item.text);
			const combined = combine(parsed, ai);
			const line = {
				file,
				id: item.id,
				text: item.text,
				parser: short(parsed),
				ai: ai ? short(ai) : `error: ${answer as string}`,
				final: short(combined.result),
				conflict: combined.conflict
			};
			report.push(line);
			if (!ai) {
				counts.failed++;
				console.log(`\n#${item.id} AI error: ${answer as string}`);
				return;
			}
			if (combined.conflict) counts.conflict++;
			else if (parsed.kind !== 'none' && ai.kind === 'none') counts.vetoed++;
			else if (parsed.kind === 'none' && ai.kind !== 'none') counts.aiOnly++;
			else counts.same++;
			if (combined.conflict || parsed.kind !== ai.kind) {
				console.log(
					`\n#${item.id} ${item.text.replace(/\s+/g, ' ').slice(0, 160)}`
				);
				console.log(`  parser: ${line.parser}`);
				console.log(`  ai:     ${line.ai}`);
				console.log(
					`  final:  ${line.final}${combined.conflict ? '  ⚠️ ' + combined.conflict : ''}`
				);
			}
		});
	}
	const out = `fixtures/ai-report${only ? '-' + only.replace(/[^a-z0-9]/gi, '') : ''}.json`;
	writeFileSync(out, JSON.stringify(report, null, 2));
	console.log('\n', counts);
	console.log(`Full report: ${out}`);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
