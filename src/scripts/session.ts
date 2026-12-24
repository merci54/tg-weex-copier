import { createInterface } from 'node:readline/promises';

const QUESTION = `This script takes the TG_SESSION of the bot. If the bot runs on another computer
now, Telegram can cancel the session and the bot stops reading the channels.
Stop the bot first, or make a second session with "npm run tg:login" and put it
into TG_SESSION_TOOLS.
Is the bot stopped? (yes/no) `;

/** Telegram cancels a session that works from two places at once */
export async function toolSession() {
	const { TG_SESSION_TOOLS, TG_SESSION } = process.env;
	if (TG_SESSION_TOOLS || !TG_SESSION) return TG_SESSION_TOOLS ?? '';
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(QUESTION);
	rl.close();
	if (answer.trim().toLowerCase() !== 'yes') process.exit(1);
	return TG_SESSION;
}
