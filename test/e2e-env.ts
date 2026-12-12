Object.assign(process.env, {
	DRY_RUN: 'true',
	TG_SESSION: '',
	ANTHROPIC_API_KEY: '',
	RISK_PER_TRADE_USD: '1',
	RISK_PER_TRADE_PCT: '0',
	MAX_LEVERAGE: '20',
	MAX_MARGIN_SHARE: '0.3',
	MAX_OPEN_POSITIONS: '5',
	DAILY_LOSS_LIMIT_USD: '10'
});
process.env['TG_BOT_TOKEN'] = '';

export {};
