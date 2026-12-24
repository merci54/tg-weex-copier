import 'dotenv/config';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { createAsk } from './ask';

async function main() {
	const apiId = Number(process.env.TG_API_ID);
	const apiHash = process.env.TG_API_HASH ?? '';
	if (!apiId || !apiHash) {
		console.error(
			'Fill TG_API_ID and TG_API_HASH in .env (https://my.telegram.org → API development tools)'
		);
		process.exit(1);
	}
	const { ask, askHidden, close } = createAsk();
	const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
		connectionRetries: 5
	});
	await client.start({
		phoneNumber: () => ask('Phone (+7...): '),
		phoneCode: () => ask('Code from Telegram: '),
		password: () =>
			askHidden('2FA password (empty if none, it is not shown): '),
		onError: error => console.error(error.message)
	});
	close();
	const session = client.session.save();
	console.log(
		'\nPut this into .env as TG_SESSION for the bot, or as TG_SESSION_TOOLS for tg:chats and tg:dump (it is a full login, never share it):\n'
	);
	console.log(session);
	await client.disconnect();
	process.exit(0);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
