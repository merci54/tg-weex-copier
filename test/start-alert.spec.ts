import { mkdtempSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetStartAlert, sendStartAlert } from '../src/telegram/start.alert';

describe('sendStartAlert', () => {
	const realFetch = global.fetch;
	let file: string;
	let sent: string[];
	let ok: boolean;

	beforeEach(() => {
		process.env.TG_BOT_TOKEN = '1:token';
		process.env.TG_BOT_OWNER_ID = '42';
		file = join(mkdtempSync(join(tmpdir(), 'copier-')), 'data', 'alert.txt');
		sent = [];
		ok = true;
		global.fetch = jest.fn(async (_: unknown, options?: RequestInit) => {
			if (!ok) throw new Error('no network');
			sent.push(JSON.parse(String(options?.body)).text);
			return new Response('{}');
		}) as typeof fetch;
	});

	afterEach(() => {
		global.fetch = realFetch;
		delete process.env.TG_BOT_TOKEN;
		delete process.env.TG_BOT_OWNER_ID;
	});

	it('does not repeat itself while systemd starts the bot again and again', async () => {
		await sendStartAlert('no database', file);
		await sendStartAlert('no database', file);
		await sendStartAlert('bad key', file);
		expect(sent).toEqual(['no database', 'bad key']);
	});

	it('reminds after half an hour', async () => {
		await sendStartAlert('no database', file);
		const before = new Date(Date.now() - 31 * 60_000);
		utimesSync(file, before, before);
		await sendStartAlert('no database', file);
		expect(sent).toHaveLength(2);
	});

	it('tries again when the message did not go out', async () => {
		ok = false;
		await sendStartAlert('no database', file);
		ok = true;
		await sendStartAlert('no database', file);
		expect(sent).toEqual(['no database']);
	});

	it('tries again when Telegram answered with an error', async () => {
		const good = global.fetch;
		global.fetch = async () => new Response('', { status: 502 });
		await sendStartAlert('no database', file);
		global.fetch = good;
		await sendStartAlert('no database', file);
		await sendStartAlert('no database', file);
		expect(sent).toEqual(['no database']);
	});

	it('tells about the same trouble again after a good start', async () => {
		await sendStartAlert('no database', file);
		forgetStartAlert(file);
		await sendStartAlert('no database', file);
		expect(sent).toHaveLength(2);
	});
});
