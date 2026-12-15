Object.assign(process.env, {
	DRY_RUN: 'true',
	TG_SESSION: '',
	ANTHROPIC_API_KEY: '',
	RISK_PER_TRADE_USD: '1',
	RISK_PER_TRADE_PCT: '0',
	RISK_BY_TOPIC: '110:0.5',
	MAX_LEVERAGE: '20',
	MAX_MARGIN_SHARE: '0.3',
	MAX_OPEN_POSITIONS: '5',
	DAILY_LOSS_LIMIT_USD: '10',
	PAPER_STATE_FILE: `${require('node:os').tmpdir()}/copier-e2e-${process.pid}.json`
});
process.env['TG_BOT_TOKEN'] = '';

export {};
