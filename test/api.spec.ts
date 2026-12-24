import { AuthController } from '../src/api/auth.controller';
import { ControlController } from '../src/api/control.controller';

describe('AuthController', () => {
	afterEach(() => void jest.useRealTimers());

	it('answers wrong passwords slowly, one after another', async () => {
		jest.useFakeTimers();
		const auth = new AuthController(
			{ adminPassword: 'right' } as never,
			{ signAsync: async () => 'token' } as never
		);
		const refused: string[] = [];
		for (const password of ['one', 'two']) {
			auth.login({ password }).catch(() => refused.push(password));
		}
		await jest.advanceTimersByTimeAsync(900);
		expect(refused).toEqual([]);
		expect(await auth.login({ password: 'right' })).toEqual({
			accessToken: 'token'
		});
		await jest.advanceTimersByTimeAsync(200);
		expect(refused).toEqual(['one']);
		await jest.advanceTimersByTimeAsync(1000);
		expect(refused).toEqual(['one', 'two']);
	});
});

describe('ControlController', () => {
	it('shows the risk of a topic and both balances', async () => {
		const controller = new ControlController(
			{
				dryRun: false,
				risk: { riskPerTradeUsd: 15, riskByTopic: new Map([[110, 8]]) }
			} as never,
			{ isPaused: async () => false } as never,
			{ connected: true } as never,
			{ lossToday: async () => 0 } as never,
			{
				name: 'weex',
				balance: async () => ({ total: 303.66, available: 284.55 })
			} as never,
			{} as never
		);
		const status = JSON.parse(JSON.stringify(await controller.status()));
		expect(status).toMatchObject({
			balanceUsdt: 303.66,
			availableUsdt: 284.55,
			risk: { riskPerTradeUsd: 15, riskByTopic: { 110: 8 } }
		});
	});

	it('tells the owner when the API pauses and resumes trading', async () => {
		const sent: string[] = [];
		let paused = false;
		const settings = {
			isPaused: async () => paused,
			setPaused: async (value: boolean) => void (paused = value)
		};
		const none = {} as never;
		const controller = new ControlController(
			none,
			settings as never,
			none,
			{ waitingLimits: async () => ['RIVERUSDT'] } as never,
			none,
			{ send: async (text: string) => void sent.push(text) } as never
		);
		await controller.pause();
		await controller.pause();
		expect(paused).toBe(true);
		expect(sent).toEqual([
			expect.stringMatching(/paused.*RIVERUSDT.*can still open/s)
		]);
		await controller.resume();
		await controller.resume();
		expect(paused).toBe(false);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toMatch(/opens new trades again/);
	});
});
