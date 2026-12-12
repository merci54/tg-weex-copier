import { createHmac } from 'node:crypto';

export function weexPrehash(
	timestamp: string,
	method: string,
	path: string,
	query: string,
	body: string
) {
	const q = query.replace(/^\?/, '');
	return `${timestamp}${method.toUpperCase()}${path}${q ? `?${q}` : ''}${body}`;
}

export function weexSign(secret: string, prehash: string) {
	return createHmac('sha256', secret).update(prehash).digest('base64');
}

export function weexHeaders(
	keys: { apiKey: string; apiSecret: string; passphrase: string },
	method: string,
	path: string,
	query: string,
	body: string,
	timestamp = Date.now().toString()
) {
	return {
		'ACCESS-KEY': keys.apiKey,
		'ACCESS-SIGN': weexSign(
			keys.apiSecret,
			weexPrehash(timestamp, method, path, query, body)
		),
		'ACCESS-TIMESTAMP': timestamp,
		'ACCESS-PASSPHRASE': keys.passphrase,
		'Content-Type': 'application/json'
	};
}
