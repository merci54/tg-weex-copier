export function normalizeChannel(value: string): string | number {
	const trimmed = value.trim();
	if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
	const link = trimmed.match(/(?:t\.me|telegram\.me)\/(?:s\/)?([A-Za-z0-9_]+)/);
	if (link?.[1]) return link[1];
	return trimmed.replace(/^@/, '');
}

export function needsDialogs(channels: (string | number)[]) {
	return channels.some(channel => typeof channel === 'number');
}
