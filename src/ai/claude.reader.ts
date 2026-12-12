import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { AiOutput, fromAi } from './ai.result';

const SYSTEM = `You read posts from a Russian crypto futures signals channel and turn each post into JSON for a copy-trading bot. Real money follows your answer, so when a post is unclear, answer kind "none".

kind "signal": a new trade with a coin, a direction, a stop and at least one target.
- symbol: the coin ticker without USDT, e.g. "XRP".
- side: LONG or SHORT (also ЛОНГ, ШОРТ, ⬆️, ⬇️).
- entry: a fixed entry price. If the entry is "рынок"/"по рынку"/"market", use null, even when a limit order is added on top ("рынок + лимит X").
  If only a limit price is given ("лимитка X", "вход X"), use that price.
- stop: the stop loss price.
- targets: the take-profit prices in the order written. Ignore numbers that are clearly risk advice (e.g. "1-3% от депозита").

kind "update": the author manages a trade that is already open.
- CLOSE: the author closed the whole trade ("закрыл", "закрываю", "закрыл в бу", "фиксирую всё").
- BREAKEVEN: the stop moves to the entry price ("стоп в бу", "переношу в безубыток"), also when the author fixes part of the trade in the same post ("часть фикс и стоп в бу").
- MOVE_STOP: the stop moves to a given price; put it in price.
- all: true when the update is about every open trade ("по всем позициям").
- symbol: the coin if the post or the replied-to post names it, else null.

kind "none" for everything else:
- partial closes that do not move the stop ("закрыл 40%", "фикс части");
- "first target hit" posts ("Первая🆗", "тп1");
- advice the author does not do themselves ("можно", "рекомендую", "я бы", "пока не двигаю");
- posts that talk about a trade closed earlier ("вовремя закрыли", "жаль что закрыли раньше");
- market reviews, results, statistics, questions and chatter.

The post may be a reply to an earlier post. Use the earlier post only to understand which trade the reply is about.

Fill every field. Use null for fields that do not apply, [] for no targets, false for all. reason: a few words on why.`;

export class ClaudeReader {
	private readonly client: Anthropic | null;

	constructor(
		apiKey: string,
		private readonly model: string
	) {
		this.client = apiKey
			? new Anthropic({ apiKey, timeout: 60_000, maxRetries: 2 })
			: null;
	}

	get enabled() {
		return this.client !== null;
	}

	async read(text: string, replied: string | null) {
		if (!this.client) return null;
		const content = replied
			? `Earlier post this one replies to:\n<replied>\n${replied}\n</replied>\n\nPost:\n<post>\n${text}\n</post>`
			: `Post:\n<post>\n${text}\n</post>`;
		const response = await this.client.beta.messages.parse({
			model: this.model,
			max_tokens: 8000,
			betas: ['server-side-fallback-2026-07-01'],
			fallbacks: 'default',
			output_config: {
				effort: 'medium',
				format: betaZodOutputFormat(AiOutput)
			},
			system: SYSTEM,
			messages: [{ role: 'user', content }]
		});
		if (response.stop_reason === 'refusal' || !response.parsed_output) {
			throw new Error(`AI gave no answer (${response.stop_reason})`);
		}
		return fromAi(response.parsed_output);
	}
}
