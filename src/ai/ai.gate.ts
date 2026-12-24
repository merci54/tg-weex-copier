import type { ParseResult } from '../parser/signal.types';

/** Authors keep finding new words for old commands, so Claude sees every text */
export function needsAi(text: string, parsed: ParseResult): boolean {
	return parsed.kind !== 'none' || /\p{L}/u.test(text);
}
