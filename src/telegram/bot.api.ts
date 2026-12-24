import { Injectable } from '@nestjs/common';
import { AppConfig } from '../config/app.config';
import { TelegramService } from './telegram.service';

const LIMIT = 4000;

export function chunks(text: string, limit = LIMIT) {
	const parts: string[] = [];
	let current = '';
	for (const line of text.split('\n')) {
		if (current && current.length + line.length + 1 > limit) {
			parts.push(current);
			current = '';
		}
		current = current ? `${current}\n${line}` : line;
		while (current.length > limit) {
			parts.push(current.slice(0, limit));
			current = current.slice(limit);
		}
	}
	if (current) parts.push(current);
	return parts;
}

export class BotError extends Error {
	constructor(
		message: string,
		readonly code: number,
		readonly retryAfterMs = 0
	) {
		super(message);
	}

	/** Telegram will refuse the same message again */
	get final() {
		return this.code >= 400 && this.code < 500 && this.code !== 429;
	}
}

interface Answer<T> {
	ok: boolean;
	result: T;
	error_code?: number;
	description?: string;
	parameters?: { retry_after?: number };
}

@Injectable()
export class BotApi {
	constructor(
		private readonly config: AppConfig,
		private readonly telegram: TelegramService
	) {}

	get enabled() {
		return Boolean(this.config.bot.token);
	}

	get ownerId() {
		return this.config.bot.ownerId || this.telegram.selfId;
	}

	async call<T>(method: string, body: object, signal?: AbortSignal) {
		const timeout = AbortSignal.timeout(
			method === 'getUpdates' ? 40000 : 15000
		);
		const response = await fetch(
			`https://api.telegram.org/bot${this.config.bot.token}/${method}`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout
			}
		);
		const data = (await response.json().catch(() => null)) as Answer<T> | null;
		if (data?.ok) return data.result;
		throw new BotError(
			data?.description ?? `${method} answered ${response.status}`,
			data?.error_code ?? response.status,
			(data?.parameters?.retry_after ?? 0) * 1000
		);
	}

	async send(chatId: string, text: string, extra: object = {}) {
		for (const part of chunks(text)) {
			await this.call('sendMessage', {
				chat_id: chatId,
				text: part,
				link_preview_options: { is_disabled: true },
				...extra
			});
		}
	}

	async notify(text: string) {
		const owner = this.ownerId;
		if (!owner) throw new Error('bot owner is unknown, set TG_BOT_OWNER_ID');
		await this.send(owner, text, { parse_mode: 'HTML' });
	}
}
