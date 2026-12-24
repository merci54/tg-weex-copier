import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export function createAsk() {
	let hidden = false;
	const output = new Writable({
		write(chunk, _encoding, done) {
			if (!hidden) process.stdout.write(chunk);
			done();
		}
	});
	const rl = createInterface({
		input: process.stdin,
		output,
		terminal: process.stdin.isTTY
	});
	return {
		ask: (question: string) => rl.question(question),
		/** The answer does not appear in the terminal */
		async askHidden(question: string) {
			const answer = rl.question(question);
			hidden = true;
			try {
				return await answer;
			} finally {
				hidden = false;
				process.stdout.write('\n');
			}
		},
		close: () => rl.close()
	};
}
