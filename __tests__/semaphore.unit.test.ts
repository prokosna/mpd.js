import { describe, expect, it } from "vitest";
import { Semaphore } from "../lib/semaphore";

const deferred = () => {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("Semaphore", () => {
	it("starts queued tasks in order as permits free up", async () => {
		const semaphore = new Semaphore(2);
		const started: number[] = [];
		const gates = [0, 1, 2, 3].map(deferred);
		const runs = gates.map((gate, i) =>
			semaphore.run(async () => {
				started.push(i);
				await gate.promise;
				return i;
			}),
		);

		await flush();
		expect(started).toEqual([0, 1]);

		gates[1].resolve();
		await flush();
		expect(started).toEqual([0, 1, 2]);

		for (const gate of gates) gate.resolve();
		await expect(Promise.all(runs)).resolves.toEqual([0, 1, 2, 3]);
	});

	it("frees the permit when a task fails", async () => {
		const semaphore = new Semaphore(1);

		await expect(
			semaphore.run(() => Promise.reject(new Error("boom"))),
		).rejects.toThrow("boom");
		await expect(semaphore.run(async () => "next")).resolves.toBe("next");
	});

	it("rejects only the tasks that have not started", async () => {
		const semaphore = new Semaphore(1);
		const gate = deferred();
		const running = semaphore.run(() => gate.promise);
		const waiting = semaphore.run(async () => "never");

		semaphore.rejectWaiting(new Error("closed"));
		gate.resolve();

		await expect(waiting).rejects.toThrow("closed");
		await expect(running).resolves.toBeUndefined();
		await expect(semaphore.run(async () => "after")).resolves.toBe("after");
	});

	it.each([0, -1, 1.5, Number.NaN])("refuses a limit of %s", (limit) => {
		expect(() => new Semaphore(limit)).toThrow(RangeError);
	});
});
