import { ParsedSignal, ParsedUpdate } from '../parser/signal.types';

export const MESSAGE_RECEIVED = 'message.received';
export const SIGNAL_PARSED = 'signal.parsed';
export const UPDATE_PARSED = 'update.parsed';

export interface MessageReceivedEvent {
	/** The row in raw_messages */
	rawId: number;
	channelId: number;
	messageId: bigint;
	replyToId: bigint | null;
	topic: number | null;
	text: string;
	postedAt: Date;
	editedAt: Date | null;
	/** The text before this edit, if the bot has seen it */
	previous: string | null;
	/** Not the first version, or an old post the bot has never seen */
	edited: boolean;
}

export interface SignalParsedEvent {
	signalId: number;
	channelId: number;
	topic: number | null;
	postedAt: Date;
	/** Later than postedAt when an edit added what was missing in the signal */
	completedAt: Date;
	text: string;
	signal: ParsedSignal;
}

export interface UpdateParsedEvent {
	channelId: number;
	messageId: bigint;
	replyToId: bigint | null;
	topic: number | null;
	signalId: number | null;
	text: string;
	/** The stop this post named before the edit */
	before: number | null;
	update: ParsedUpdate;
}

export const ALERT = 'alert';

export interface AlertEvent {
	key: string;
	text: string;
	/** The trouble with this key is over */
	over?: boolean;
}
