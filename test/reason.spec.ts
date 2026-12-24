import { reason } from '../src/common/reason';

describe('reason', () => {
	it('makes one line of a Prisma error', () => {
		const error = new Error(
			"\nInvalid `prisma.position.findMany()` invocation:\n\n\nCan't reach database server"
		);
		expect(reason(error)).toBe("Can't reach database server");
	});

	it('names the code when Prisma has no words left', () => {
		const error = Object.assign(
			new Error('\nInvalid `prisma.position.findMany()` invocation:\n\n\n'),
			{ code: 'ECONNREFUSED' }
		);
		expect(reason(error)).toBe('database error (ECONNREFUSED)');
	});

	it('never answers with an empty line', () => {
		expect(reason(new AggregateError([], ''))).toBe('AggregateError');
	});

	it('names the cause that fetch hides', () => {
		const error = new TypeError('fetch failed', {
			cause: { code: 'ECONNRESET' }
		});
		expect(reason(error)).toBe('fetch failed (ECONNRESET)');
	});

	it('survives a thrown string', () => {
		expect(reason('oops')).toBe('oops');
	});
});
