import { ConfigService } from '@nestjs/config';
import { Injectable } from '@nestjs/common';
import { parseTopicRisk } from '../risk/risk';

const REQUIRED = ['DATABASE_URL', 'JWT_SECRET', 'ADMIN_PASSWORD'];

const NUMERIC = [
	'PORT',
	'RISK_PER_TRADE_USD',
	'RISK_PER_TRADE_PCT',
	'FEE_RATE',
	'MAX_LEVERAGE',
	'MAX_OPEN_POSITIONS',
	'DAILY_LOSS_LIMIT_USD',
	'MAX_MARGIN_SHARE',
	'ENTRY_TOLERANCE_PCT',
	'LIMIT_ORDER_TTL_MIN',
	'MAX_SIGNAL_AGE_MIN',
	'MAX_STOP_DISTANCE_PCT',
	'PAPER_BALANCE_USD',
	'POSITION_POLL_SEC'
];

/** With a 0 in one of these the bot skips every new signal */
const LIMITS = [
	'MAX_OPEN_POSITIONS',
	'DAILY_LOSS_LIMIT_USD',
	'MAX_MARGIN_SHARE',
	'MAX_SIGNAL_AGE_MIN',
	'MAX_STOP_DISTANCE_PCT'
];

/** Outside of these a percent was taken for a share or ms for seconds */
const RANGES: [string, number, number][] = [
	['FEE_RATE', 0, 0.005],
	['MAX_MARGIN_SHARE', 0, 1],
	['MAX_LEVERAGE', 1, 1000],
	['POSITION_POLL_SEC', 2, 60]
];

export function validateEnv(env: Record<string, unknown>) {
	const missing = REQUIRED.filter(key => !env[key]);
	if (missing.length) {
		throw new Error(`Missing env: ${missing.join(', ')}`);
	}
	if (!['true', 'false', '', undefined].includes(env['DRY_RUN'] as string)) {
		throw new Error(`DRY_RUN must be true or false, not "${env['DRY_RUN']}"`);
	}
	if (
		env['DRY_RUN'] === 'false' &&
		!(
			env['WEEX_API_KEY'] &&
			env['WEEX_API_SECRET'] &&
			env['WEEX_API_PASSPHRASE']
		)
	) {
		throw new Error(
			'DRY_RUN=false needs WEEX_API_KEY, WEEX_API_SECRET, WEEX_API_PASSPHRASE'
		);
	}
	if (env['DRY_RUN'] === 'false' && !env['WEEX_BASE_URL']) {
		throw new Error(
			'DRY_RUN=false needs WEEX_BASE_URL, without it orders go to the demo'
		);
	}
	const example = ['JWT_SECRET', 'ADMIN_PASSWORD'].filter(
		key => env[key] === 'change-me'
	);
	if (env['DRY_RUN'] === 'false' && example.length) {
		throw new Error(`Set your own ${example.join(' and ')} for live trading`);
	}
	const bad = NUMERIC.filter(key => {
		const raw = env[key];
		if (raw === undefined || raw === '') return false;
		const value = Number(raw);
		return !Number.isFinite(value) || value < 0;
	});
	if (bad.length) {
		throw new Error(`Not a valid number in env: ${bad.join(', ')}`);
	}
	if (
		typeof env['RISK_BY_TOPIC'] === 'string' &&
		!parseTopicRisk(env['RISK_BY_TOPIC'])
	) {
		throw new Error('RISK_BY_TOPIC must look like 110:8,86:5');
	}
	for (const [key, min, max] of RANGES) {
		if (env[key] && (Number(env[key]) < min || Number(env[key]) > max)) {
			throw new Error(`${key} must be from ${min} to ${max}`);
		}
	}
	return env;
}

@Injectable()
export class AppConfig {
	constructor(private readonly config: ConfigService) {}

	private str(key: string, fallback = '') {
		return this.config.get<string>(key) || fallback;
	}

	private num(key: string, fallback: number) {
		const raw = this.config.get<string>(key);
		if (raw === undefined || raw === '') return fallback;
		const value = Number(raw);
		return Number.isFinite(value) ? value : fallback;
	}

	get dryRun() {
		return this.str('DRY_RUN', 'true') !== 'false';
	}

	get port() {
		return this.num('PORT', 3000);
	}

	get host() {
		return this.str('HOST', '127.0.0.1');
	}

	get jwtSecret() {
		return this.str('JWT_SECRET');
	}

	get adminPassword() {
		return this.str('ADMIN_PASSWORD');
	}

	get telegram() {
		return {
			apiId: this.num('TG_API_ID', 0),
			apiHash: this.str('TG_API_HASH'),
			session: this.str('TG_SESSION'),
			channels: this.str('TG_CHANNELS')
				.split(',')
				.map(item => item.trim())
				.filter(Boolean),
			notify: this.str('NOTIFY_TELEGRAM', 'true') !== 'false'
		};
	}

	get ai() {
		return {
			apiKey: this.str('ANTHROPIC_API_KEY'),
			model: this.str('AI_MODEL', 'claude-opus-5-5')
		};
	}

	get weex() {
		return {
			baseUrl: this.str('WEEX_BASE_URL', 'https://api-sim.weex.com'),
			apiKey: this.str('WEEX_API_KEY'),
			apiSecret: this.str('WEEX_API_SECRET'),
			passphrase: this.str('WEEX_API_PASSPHRASE')
		};
	}

	get bot() {
		return {
			token: this.str('TG_BOT_TOKEN'),
			ownerId: this.str('TG_BOT_OWNER_ID')
		};
	}

	get risk() {
		return {
			riskPerTradeUsd: this.num('RISK_PER_TRADE_USD', 1),
			riskPerTradePct: this.num('RISK_PER_TRADE_PCT', 0),
			riskByTopic:
				parseTopicRisk(this.str('RISK_BY_TOPIC')) ?? new Map<number, number>(),
			feeRate: this.num('FEE_RATE', 0.0008),
			maxLeverage: this.num('MAX_LEVERAGE', 20),
			maxOpenPositions: this.num('MAX_OPEN_POSITIONS', 3),
			dailyLossLimitUsd: this.num('DAILY_LOSS_LIMIT_USD', 5),
			maxMarginShare: this.num('MAX_MARGIN_SHARE', 0.3),
			entryTolerancePct: this.num('ENTRY_TOLERANCE_PCT', 0.5),
			limitOrderTtlMin: this.num('LIMIT_ORDER_TTL_MIN', 60),
			maxSignalAgeMin: this.num('MAX_SIGNAL_AGE_MIN', 5),
			maxStopDistancePct: this.num('MAX_STOP_DISTANCE_PCT', 15),
			paperBalanceUsd: this.num('PAPER_BALANCE_USD', 100)
		};
	}

	/** Not a reason to stop: the open trades still need the bot */
	get zeroLimits() {
		return LIMITS.filter(key => this.num(key, 1) === 0);
	}

	get positionPollMs() {
		return this.num('POSITION_POLL_SEC', 5) * 1000;
	}
}
