export type Side = 'LONG' | 'SHORT';

export interface ParsedSignal {
	kind: 'signal';
	symbol: string;
	side: Side;
	entry: number | null;
	stop: number;
	targets: number[];
}

export type UpdateAction = 'BREAKEVEN' | 'CLOSE' | 'MOVE_STOP';

export interface ParsedUpdate {
	kind: 'update';
	action: UpdateAction;
	symbol: string | null;
	price: number | null;
	all: boolean;
}

export interface NotParsed {
	kind: 'none';
	reason: string;
}

export type ParseResult = ParsedSignal | ParsedUpdate | NotParsed;
