import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';

async function main() {
	const apiId = Number(process.env.TG_API_ID);
	const apiHash = process.env.TG_API_HASH ?? '';
	if (!apiId || !apiHash) {
		console.error(
			'Fill TG_API_ID and TG_API_HASH in .env (https://my.telegram.org → API development tools)'
		);
		process.exit(1);
	}
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
		connectionRetries: 5
	});
	await client.start({
		phoneNumber: () => rl.question('Phone (+7...): '),
		phoneCode: () => rl.question('Code from Telegram: '),
		password: () => rl.question('2FA password (empty if none): '),
		onError: error => console.error(error.message)
	});
	rl.close();
	const session = client.session.save();
	console.log(
		'\nPut this into .env as TG_SESSION (it is a full login, never share it):\n'
	);
	console.log(session);
	await client.disconnect();
	process.exit(0);
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
