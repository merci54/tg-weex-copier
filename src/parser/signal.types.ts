export type Side = 'LONG' | 'SHORT';

export interface ParsedSignal {
	kind: 'signal';
	symbol: string;
	side: Side;
	entry: number | null;
	stop: number;
	targets: number[];
	/** The post names neither a price nor the market, so the entry is a guess */
	noEntry?: boolean;
	/** Targets on the wrong side of the stop, most likely typos */
	ignored?: number[];
}

export type UpdateAction =
	| 'BREAKEVEN'
	| 'CLOSE'
	| 'MOVE_STOP'
	| 'PARTIAL'
	| 'CANCEL_ENTRY'
	/** The author adds or moves a take, the bot only tells the owner */
	| 'MOVE_TAKE';

export interface ParsedUpdate {
	kind: 'update';
	action: UpdateAction;
	symbol: string | null;
	price: number | null;
	all: boolean;
	partial: boolean;
	percent: number | null;
	ofInitial: boolean;
	take: number | null;
	/** The post may be about a part, so the bot must not close all by it */
	unsure?: boolean;
}

export interface NotParsed {
	kind: 'none';
	reason: string;
	/** A close next to doubtful words, it counts only when Claude sees it too */
	closes?: boolean;
}

export type ParseResult = ParsedSignal | ParsedUpdate | NotParsed;
