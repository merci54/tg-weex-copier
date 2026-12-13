import { Serial } from '../src/common/serial';
import { editedFields } from '../src/signals/signals.service';

describe('Serial', () => {
	it('runs tasks one at a time in order', async () => {
		const serial = new Serial();
		const log: string[] = [];
		const task = (name: string, ms: number) => () =>
			new Promise<void>(resolve => {
				log.push(`${name} start`);
				setTimeout(() => {
					log.push(`${name} end`);
					resolve();
				}, ms);
			});
		await Promise.all([serial.run(task('a', 20)), serial.run(task('b', 1))]);
		expect(log).toEqual(['a start', 'a end', 'b start', 'b end']);
	});

	it('keeps going after a failed task', async () => {
		const serial = new Serial();
		await expect(
			serial.run(() => Promise.reject(new Error('boom')))
		).rejects.toThrow('boom');
		await expect(serial.run(() => Promise.resolve(1))).resolves.toBe(1);
	});
});

describe('editedFields', () => {
	const saved = {
		symbol: 'ETH',
		side: 'LONG',
		entry: null,
		targets: [2040, 2080]
	};
	const signal = {
		kind: 'signal' as const,
		symbol: 'ETH',
		side: 'LONG' as const,
		entry: null,
		stop: 1960,
		targets: [2040, 2080]
	};

	it('sees nothing when only the stop changed', () => {
		expect(editedFields(saved, { ...signal, stop: 1970 })).toEqual([]);
	});

	it('lists a changed side and targets', () => {
		expect(
			editedFields(saved, { ...signal, side: 'SHORT', targets: [1900] })
		).toEqual(['side SHORT', 'targets 1900']);
	});
});
