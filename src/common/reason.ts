const PRISMA = /^Invalid `[^`]+` invocation:/;

/** One readable line: Prisma errors span many lines, fetch hides its cause */
export function reason(error: unknown) {
	const { message, name, code, cause } = (error ?? {}) as Partial<Error> & {
		code?: unknown;
		cause?: { code?: unknown };
	};
	const line = String(message ?? error)
		.replace(/\s+/g, ' ')
		.trim();
	const text =
		line.replace(PRISMA, '').trim().slice(0, 300) ||
		(PRISMA.test(line) ? 'database error' : String(name));
	const tag = cause?.code ?? code;
	return typeof tag === 'string' && !text.includes(tag)
		? `${text} (${tag})`
		: text;
}
