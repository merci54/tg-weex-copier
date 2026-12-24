import { AppConfig, validateEnv } from '../src/config/app.config';

const BASE = { DATABASE_URL: 'x', JWT_SECRET: 'x', ADMIN_PASSWORD: 'x' };
const LIVE = {
	...BASE,
	DRY_RUN: 'false',
	JWT_SECRET: 'a long secret',
	ADMIN_PASSWORD: 'a long password',
	WEEX_API_KEY: 'x',
	WEEX_API_SECRET: 'x',
	WEEX_API_PASSPHRASE: 'x',
	WEEX_BASE_URL: 'https://api-contract.weex.com'
};

describe('validateEnv', () => {
	it('starts on paper with the bare minimum', () => {
		expect(validateEnv(BASE)).toBe(BASE);
	});

	it('refuses live trading without an exchange address', () => {
		expect(validateEnv(LIVE)).toBe(LIVE);
		expect(() => validateEnv({ ...LIVE, WEEX_BASE_URL: '' })).toThrow(
			/WEEX_BASE_URL/
		);
	});

	it.each(['JWT_SECRET', 'ADMIN_PASSWORD'])(
		'refuses live trading with %s from the example',
		key => {
			expect(() => validateEnv({ ...LIVE, [key]: 'change-me' })).toThrow(key);
			expect(() => validateEnv({ ...BASE, [key]: 'change-me' })).not.toThrow();
		}
	);

	it.each(['False', '0', 'no', ' false'])(
		'does not guess what DRY_RUN=%s means',
		value => {
			expect(() => validateEnv({ ...LIVE, DRY_RUN: value })).toThrow(/DRY_RUN/);
		}
	);

	it.each([
		['MAX_LEVERAGE', '0'],
		['MAX_MARGIN_SHARE', '30'],
		['FEE_RATE', '0.08'],
		['FEE_RATE', '0.008'],
		['POSITION_POLL_SEC', '0'],
		['POSITION_POLL_SEC', '5000']
	])('refuses %s=%s', (key, value) => {
		expect(() => validateEnv({ ...BASE, [key]: value })).toThrow(key);
		expect(() => validateEnv({ ...BASE, [key]: '' })).not.toThrow();
	});

	it('accepts wide but sensible limits', () => {
		const wide = {
			...LIVE,
			RISK_PER_TRADE_USD: '15',
			RISK_BY_TOPIC: '110:8',
			FEE_RATE: '0.0008',
			MAX_LEVERAGE: '1000',
			MAX_MARGIN_SHARE: '1',
			MAX_OPEN_POSITIONS: '6',
			DAILY_LOSS_LIMIT_USD: '300',
			POSITION_POLL_SEC: '5'
		};
		expect(validateEnv(wide)).toBe(wide);
	});

	it('refuses a number with a typo', () => {
		expect(() => validateEnv({ ...BASE, FEE_RATE: '0,0008' })).toThrow(
			/FEE_RATE/
		);
	});
});

describe('AppConfig', () => {
	it('starts with a limit of zero, open trades still need the bot', () => {
		const env: Record<string, string> = {
			...LIVE,
			MAX_OPEN_POSITIONS: '0',
			DAILY_LOSS_LIMIT_USD: '',
			MAX_SIGNAL_AGE_MIN: '5'
		};
		expect(() => validateEnv(env)).not.toThrow();
		const config = new AppConfig({ get: (key: string) => env[key] } as never);
		expect(config.zeroLimits).toEqual(['MAX_OPEN_POSITIONS']);
	});

	it('keeps the default for a line without a value', () => {
		const config = new AppConfig({ get: () => '' } as never);
		expect(config.host).toBe('127.0.0.1');
		expect(config.dryRun).toBe(true);
		expect(config.weex.baseUrl).toMatch(/^https/);
	});
});
