import {
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';

const FILE = 'data/start-alert.txt';
const REPEAT_MS = 30 * 60_000;

function wasSent(text: string, file: string) {
	try {
		return (
			Date.now() - statSync(file).mtimeMs < REPEAT_MS &&
			readFileSync(file, 'utf8') === text
		);
	} catch {
		return false;
	}
}

/** For a start that failed before the app and its notifier exist */
export async function sendStartAlert(text: string, file = FILE) {
	try {
		// Nest reads .env itself, but not when a value in it is wrong
		process.loadEnvFile();
	} catch {
		// Without .env the variables come from the system
	}
	const token = process.env.TG_BOT_TOKEN;
	const chat = process.env.TG_BOT_OWNER_ID;
	// systemd starts a broken bot every 10 seconds, one message is enough
	if (!token || !chat || wasSent(text, file)) return;
	try {
		const response = await fetch(
			`https://api.telegram.org/bot${token}/sendMessage`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ chat_id: chat, text }),
				signal: AbortSignal.timeout(10000)
			}
		);
		if (!response.ok) return;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text);
	} catch {
		// The next start tries again
	}
}

export function forgetStartAlert(file = FILE) {
	rmSync(file, { force: true });
}
