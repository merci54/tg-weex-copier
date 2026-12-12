export interface ChannelTarget {
	peer: string | number;
	topic: number | null;
}

interface ReplyHeader {
	className?: string;
	forumTopic?: boolean;
	replyToTopId?: number;
	replyToMsgId?: number;
}

export function parseChannel(value: string): ChannelTarget {
	let rest = value.trim();
	let topic: number | null = null;
	const withTopic = rest.match(/^(.*[^/])\/(\d+)$/);
	if (withTopic?.[1] && !/t\.me\/(?:s\/)?[A-Za-z0-9_]+$/.test(rest)) {
		rest = withTopic[1];
		topic = Number(withTopic[2]);
	}
	const privateLink = rest.match(/t\.me\/c\/(\d+)/);
	if (privateLink?.[1]) return { peer: Number(`-100${privateLink[1]}`), topic };
	if (/^-?\d+$/.test(rest)) return { peer: Number(rest), topic };
	const link = rest.match(/(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z0-9_]+)/);
	if (link?.[1]) return { peer: link[1], topic };
	return { peer: rest.replace(/^@/, ''), topic };
}

export function needsDialogs(targets: ChannelTarget[]) {
	return targets.some(target => typeof target.peer === 'number');
}

export function topicOf(replyTo: ReplyHeader | null | undefined) {
	if (!replyTo || replyTo.className !== 'MessageReplyHeader') return 1;
	if (!replyTo.forumTopic) return 1;
	return replyTo.replyToTopId ?? replyTo.replyToMsgId ?? 1;
}

export function replyToOf(replyTo: ReplyHeader | null | undefined) {
	if (!replyTo || replyTo.className !== 'MessageReplyHeader') return null;
	const id = replyTo.replyToMsgId;
	if (!id) return null;
	if (replyTo.forumTopic && !replyTo.replyToTopId) return null;
	return id;
}
