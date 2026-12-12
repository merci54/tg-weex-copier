import { parseChannel, topicOf } from '../src/telegram/channel';

describe('parseChannel', () => {
	it.each([
		['@signals', { peer: 'signals', topic: null }],
		['signals', { peer: 'signals', topic: null }],
		['https://t.me/signals', { peer: 'signals', topic: null }],
		['t.me/s/signals', { peer: 'signals', topic: null }],
		['-1001234567890', { peer: -1001234567890, topic: null }],
		['-1004420092385/2', { peer: -1004420092385, topic: 2 }],
		['@signals/3', { peer: 'signals', topic: 3 }],
		['https://t.me/c/4420092385/3', { peer: -1004420092385, topic: 3 }]
	])('%s', (input, expected) => {
		expect(parseChannel(input)).toEqual(expected);
	});
});

describe('topicOf', () => {
	it('returns General for messages without a topic header', () => {
		expect(topicOf(undefined)).toBe(1);
		expect(topicOf({ className: 'MessageReplyHeader', replyToMsgId: 50 })).toBe(
			1
		);
	});

	it('reads the topic of forum messages', () => {
		expect(
			topicOf({
				className: 'MessageReplyHeader',
				forumTopic: true,
				replyToMsgId: 2
			})
		).toBe(2);
		expect(
			topicOf({
				className: 'MessageReplyHeader',
				forumTopic: true,
				replyToMsgId: 900,
				replyToTopId: 3
			})
		).toBe(3);
	});
});
