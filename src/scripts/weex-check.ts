import 'dotenv/config';
import { weexHeaders } from '../exchange/weex.signer';

const baseUrl = process.env.WEEX_BASE_URL ?? 'https://api-sim.weex.com';
const keys = {
	apiKey: process.env.WEEX_API_KEY ?? '',
	apiSecret: process.env.WEEX_API_SECRET ?? '',
	passphrase: process.env.WEEX_API_PASSPHRASE ?? ''
};

async function get(path: string, query = '', auth = true) {
	const headers = auth ? weexHeaders(keys, 'GET', path, query, '') : {};
	const response = await fetch(`${baseUrl}${path}${query ? `?${query}` : ''}`, {
		headers
	});
	const text = await response.text();
	return {
		status: response.status,
		body: text.length > 600 ? `${text.slice(0, 600)}...` : text
	};
}

async function main() {
	console.log(`WEEX: ${baseUrl}\n`);
	console.log(
		'ticker BTCUSDT',
		await get('/capi/v3/market/ticker/24hr', 'symbol=BTCUSDT', false)
	);
	if (!keys.apiKey || !keys.apiSecret || !keys.passphrase) {
		console.log('\nNo API keys in .env, only public data checked');
		return;
	}
	console.log('\nbalance', await get('/capi/v3/account/balance'));
	console.log(
		'\npositions',
		await get('/capi/v3/account/position/allPosition')
	);
	console.log('\nThis script only reads. It never places orders.');
}

main().catch(error => {
	console.error(error);
	process.exit(1);
});
