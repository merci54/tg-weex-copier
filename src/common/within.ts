/** For calls that can hang, such as Telegram while it reconnects */
export async function within<T>(ms: number, work: Promise<T>) {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`no answer in ${ms / 1000} s`)),
			ms
		);
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
	}
}
