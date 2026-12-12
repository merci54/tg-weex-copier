import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { parseMessage } from '../parser/signal.parser';

async function main() {
	const limit = Number(process.argv[2] ?? 200);
	const apiId = Number(process.env.TG_API_ID);
	const apiHash = process.env.TG_API_HASH ?? '';
	const session = process.env.TG_SESSION ?? '';
	const channels = (process.env.TG_CHANNELS ?? '')
		.split(',')
		.map(item => item.trim())
		.filter(Boolean);
	if (!apiId || !apiHash || !session || !channels.length) {
		console.error(
			'Need TG_API_ID, TG_API_HASH, TG_SESSION and TG_CHANNELS in .env'
		);
		process.exit(1);
	}

	const client = new TelegramClient(
		new StringSession(session),
		apiId,
		apiHash,
		{ connectionRetries: 5 }
	);
	await client.connect();
	mkdirSync('fixtures', { recursive: true });

	for (const channel of channels) {
		const messages = await client.getMessages(channel, { limit });
		const rows = messages
			.filter(
				(message): message is Api.Message =>
					message.className === 'Message' && !!message.message
			)
			.map(message => ({
				id: message.id,
				date: new Date(message.date * 1000).toISOString(),
				text: message.message,
				parsed: parseMessage(message.message)
			}));
		const file = join(
			'fixtures',
			`${channel.replace(/[^a-z0-9_-]/gi, '_')}.json`
		);
		writeFileSync(file, JSON.stringify(rows, null, '\t'));
		const signals = rows.filter(row => row.parsed.kind === 'signal').length;
		const updates = rows.filter(row => row.parsed.kind === 'update').length;
		console.log(
			`${channel}: ${rows.length} posts, ${signals} signals, ${updates} updates → ${file}`
		);
	}
	await client.disconnect();
	process.exit(0);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
