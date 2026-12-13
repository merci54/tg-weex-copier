import { CUES, normalize } from '../parser/signal.parser';
import type { ParseResult } from '../parser/signal.types';

export function needsAi(text: string, parsed: ParseResult): boolean {
	if (parsed.kind !== 'none') return true;
	const normalized = normalize(text);
	return CUES.some(cue => cue.test(normalized));
}
