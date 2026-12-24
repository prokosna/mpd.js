interface Waiter {
	resolve: () => void;
	reject: (reason: Error) => void;
}

/** Limits how many asynchronous tasks run at once; the rest queue in FIFO order. */
export class Semaphore {
	private available: number;
	private waiting: Waiter[] = [];

	/**
	 * @param limit - Number of tasks allowed to run at once.
	 * @throws {RangeError} If `limit` is not a positive integer.
	 */
	constructor(limit: number) {
		if (!Number.isInteger(limit) || limit < 1) {
			throw new RangeError(
				`Semaphore limit must be a positive integer: ${limit}`,
			);
		}
		this.available = limit;
	}

	/** Runs `task` once a permit is free and returns its outcome. */
	async run<T>(task: () => Promise<T>): Promise<T> {
		await this.acquire();
		try {
			return await task();
		} finally {
			this.release();
		}
	}

	/** Rejects every task that has not started yet. Running tasks are unaffected. */
	rejectWaiting(reason: Error): void {
		for (const waiter of this.waiting.splice(0)) {
			waiter.reject(reason);
		}
	}

	private acquire(): Promise<void> {
		if (this.available > 0) {
			this.available--;
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			this.waiting.push({ resolve, reject });
		});
	}

	private release(): void {
		const next = this.waiting.shift();
		if (next) {
			next.resolve();
		} else {
			this.available++;
		}
	}
}
