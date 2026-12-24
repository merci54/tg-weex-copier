import 'dotenv/config';
import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { toolSession } from './session';

async function main() {
	const client = new TelegramClient(
		new StringSession(await toolSession()),
		Number(process.env.TG_API_ID),
		process.env.TG_API_HASH ?? '',
		{ connectionRetries: 3 }
	);
	await client.connect();
	const dialogs = await client.getDialogs({ limit: 300 });
	for (const dialog of dialogs) {
		if (dialog.entity?.className !== 'Channel') continue;
		const channel = dialog.entity as Api.Channel;
		const kind = channel.forum
			? 'forum'
			: channel.megagroup
				? 'group'
				: 'channel';
		const name = channel.username ? `@${channel.username}` : '(private)';
		console.log(`${kind}\t-100${channel.id}\t${name}\t${channel.title}`);
		if (!channel.forum) continue;
		try {
			const result = await client.getForumTopics(channel, { limit: 50 });
			for (const topic of result.topics) {
				if (topic.className === 'ForumTopic') {
					console.log(`\t  topic ${topic.id}\t${topic.title}`);
				}
			}
		} catch (error) {
			console.log(`\t  topics: ${(error as Error).message}`);
		}
	}
	await client.disconnect();
	process.exit(0);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
