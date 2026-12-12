import { normalizeChannel } from '../src/telegram/channel';

describe('normalizeChannel', () => {
	it.each([
		['@signals', 'signals'],
		['signals', 'signals'],
		['https://t.me/signals', 'signals'],
		['t.me/s/signals', 'signals'],
		['-1001234567890', -1001234567890]
	])('%s', (input, expected) => {
		expect(normalizeChannel(input)).toBe(expected);
	});
});
