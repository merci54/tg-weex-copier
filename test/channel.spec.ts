import {
	parseChannel,
	replyToOf,
	topicOf,
	unreadTopics
} from '../src/telegram/channel';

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

describe('unreadTopics', () => {
	it('finds a topic with its own risk that is not read', () => {
		const risks = new Map([
			[110, 8],
			[100, 5]
		]);
		expect(unreadTopics(['@forum/2', '@forum/110'], risks)).toEqual([100]);
		expect(unreadTopics(['@forum'], risks)).toEqual([110, 100]);
	});

	it('finds a topic whose forum is also read as a whole', () => {
		const risks = new Map([[110, 8]]);
		expect(unreadTopics(['@forum/110', '@forum'], risks)).toEqual([110]);
		expect(unreadTopics(['@forum/110', '@other'], risks)).toEqual([]);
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

describe('replyToOf', () => {
	const header = { className: 'MessageReplyHeader', replyToMsgId: 900 };

	it('names the post a message answers', () => {
		expect(replyToOf(header)).toBe(900);
		expect(replyToOf({ ...header, forumTopic: true, replyToTopId: 3 })).toBe(
			900
		);
	});

	it('does not take the first post of a topic for an answer', () => {
		expect(replyToOf({ ...header, forumTopic: true })).toBeNull();
	});

	it('is empty without an answer', () => {
		expect(replyToOf(undefined)).toBeNull();
		expect(replyToOf({ className: 'MessageReplyStoryHeader' })).toBeNull();
	});
});
