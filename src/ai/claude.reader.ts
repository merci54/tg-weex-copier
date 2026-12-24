import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { AiOutput, fromAi } from './ai.result';

const PAUSE_MS = 2000;

const SYSTEM = `You read posts from a Russian crypto futures signals channel and turn each post into JSON for a copy-trading bot. Real money follows your answer, so when a post is unclear, answer kind "none".

kind "signal": a new trade with a coin, a direction, a stop and at least one target.
- symbol: the coin ticker without USDT, e.g. "XRP".
- side: LONG or SHORT (also ЛОНГ, ШОРТ, ⬆️, ⬇️).
- entry: a fixed entry price. If the entry is "рынок"/"по рынку"/"market", use null, even when a limit order is added on top ("рынок + лимит X").
  If only a limit price is given ("лимитка X", "вход X"), use that price.
- stop: the stop loss price.
- targets: the take-profit prices in the order written. Ignore numbers that are clearly risk advice (e.g. "1-3% от депозита").

The bot trades on WEEX ("Викс"). When a post gives different prices for different exchanges, use the WEEX one. A number with a time unit ("5м", "15m", "1ч") is a chart timeframe, never a price.

kind "update": the author manages a trade that is already open.
- CLOSE: the author closed the whole trade ("закрыл", "закрываю", "закрыл в бу", "фиксирую всё").
- BREAKEVEN: the stop moves to the entry price ("стоп в бу", "переношу в безубыток"), also when the author fixes part of the trade in the same post ("часть фикс и стоп в бу").
- MOVE_STOP: the stop moves to a given price; put it in price.
- CANCEL_ENTRY: the author cancels a limit entry order that has not filled ("отменил лимитку", "лимитку снимаю"). This is not a close. If the same post also closes the trade ("закрыть в бу, лимитку снимаю"), answer CLOSE.
- PARTIAL: the author closes only part of the trade ("закрыл 40%", "фикс части", "часть фикс") and does not move the stop. Also when the author tells those whose take was not reached to close that take by hand ("у кого не взяло, фиксируйте руками первый тейк" is PARTIAL with take 1).
- MOVE_TAKE: the author adds a take-profit at a given price or moves one there ("добавляю промежуточный тейк на 0.86", "второй тейк смещаю на 82.36"); put it in price. Nothing is sold by such a post.
- partial: true when the post closes part of the trade, also together with BREAKEVEN or MOVE_STOP ("часть фикс и стоп в бу" is BREAKEVEN with partial true).
- percent: the part closed in percent when written ("фикс 50%" is 50), else null.
- ofInitial: true when that percent is counted from the initial position size ("30% от изначального"), false when it is counted from what is left or the post does not say.
- take: which take the author fixes by market or moves when named ("фиксирую второй тейк" is 2), else null.
- all: true only when the post itself says it is about every open trade ("по всем позициям"), never just because no coin is named.
- symbol: the coin if the post or the replied-to post names it, else null. Do not guess.

kind "none" for everything else:
- "first target hit" posts ("Первая🆗", "тп1");
- advice the author does not do themselves ("можно", "рекомендую", "я бы", "пока не двигаю");
- posts that talk about a trade closed earlier ("вовремя закрыли", "жаль что закрыли раньше");
- market reviews, results, statistics, questions and chatter.

The post may be a reply to an earlier post. Use the earlier post only to understand which trade the reply is about.

Fill every field. Use null for fields that do not apply, [] for no targets, false for all, partial and ofInitial. reason: a few words on why.`;

export class ClaudeReader {
	private readonly client: Anthropic | null;

	constructor(
		apiKey: string,
		private readonly model: string
	) {
		this.client = apiKey
			? new Anthropic({ apiKey, timeout: 20_000, maxRetries: 0 })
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
		const response = await this.ask(content).catch(async error => {
			if (!passes(error)) throw error;
			await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
			return this.ask(content);
		});
		if (response.stop_reason === 'refusal' || !response.parsed_output) {
			throw new Error(`AI gave no answer (${response.stop_reason})`);
		}
		const result = fromAi(response.parsed_output);
		if (result.kind !== 'update' || !result.symbol) return result;
		// A coin that neither post names is a guess
		const named = `${text}\n${replied ?? ''}`
			.toUpperCase()
			.includes(result.symbol);
		return named ? result : { ...result, symbol: null };
	}

	private ask(content: string) {
		return this.client!.beta.messages.parse({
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
	}
}

/** Overload and network errors pass, a timeout has cost 20 s already */
function passes(error: { name?: string; status?: number }) {
	const { name, status } = error;
	if (status === undefined) return name === 'APIConnectionError';
	return status === 429 || status >= 500;
}
