import { Injectable } from '@nestjs/common';

export class Serial {
	private tail: Promise<unknown> = Promise.resolve();

	run<T>(task: () => Promise<T>): Promise<T> {
		const next = this.tail.then(task, task);
		this.tail = next.catch(() => undefined);
		return next;
	}
}

@Injectable()
export class TradingLock extends Serial {}
