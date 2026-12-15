import { ParsedSignal, ParsedUpdate } from '../parser/signal.types';

export const MESSAGE_RECEIVED = 'message.received';
export const SIGNAL_PARSED = 'signal.parsed';
export const UPDATE_PARSED = 'update.parsed';

export interface MessageReceivedEvent {
	channelId: number;
	messageId: bigint;
	replyToId: bigint | null;
	topic: number | null;
	text: string;
	postedAt: Date;
	edited: boolean;
}

export interface SignalParsedEvent {
	signalId: number;
	channelId: number;
	topic: number | null;
	postedAt: Date;
	signal: ParsedSignal;
}

export interface UpdateParsedEvent {
	channelId: number;
	messageId: bigint;
	replyToId: bigint | null;
	topic: number | null;
	signalId: number | null;
	update: ParsedUpdate;
}

export const ALERT = 'alert';

export interface AlertEvent {
	key: string;
	text: string;
}
