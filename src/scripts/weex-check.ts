import 'dotenv/config';
import { ConfigService } from '@nestjs/config';
import { reason } from '../common/reason';
import { AppConfig } from '../config/app.config';
import { WeexClient } from '../exchange/weex.client';

const COIN = 'BTCUSDT';
const WEEK_MS = 7 * 24 * 60 * 60_000;

async function check<T>(title: string, read: () => Promise<T>) {
	try {
		const result = await read();
		console.log(`✅ ${title}:`, result);
		return result;
	} catch (error) {
		console.log(`❌ ${title}: ${reason(error)}`);
		process.exitCode = 1;
		return null;
	}
}

/** Everything the bot reads from WEEX, by the code of the bot itself */
async function main() {
	const { weex } = new AppConfig(new ConfigService());
	const client = new WeexClient({ weex } as AppConfig);
	console.log(`WEEX: ${weex.baseUrl}\n`);
	await check(`price of ${COIN}`, () => client.lastPrice(COIN));
	await check(`limits of ${COIN}`, async () => {
		const info = await client.symbolInfo(COIN);
		if (!info) throw new Error('not in the list of coins');
		return info;
	});
	if (client.hasKeys) {
		await check('balance', () => client.balance());
		const open = await check('positions', () => client.positions());
		await check('stops and takes', () => client.waitingOrders());
		const symbols = new Set(open?.map(item => item.symbol));
		for (const symbol of symbols.size ? symbols : [COIN]) {
			await check(`fills of ${symbol} in 7 days`, () =>
				client.fills(symbol, Date.now() - WEEK_MS)
			);
		}
	} else {
		console.log('\nNo API keys in .env, only public data is checked');
	}
	console.log('\nThis script only reads. It never places orders.');
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
