import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client, Command } from "../lib";

const mocks = vi.hoisted(() => ({
	createConnection: vi.fn(),
	write: vi.fn(),
}));

vi.mock("node:net", () => ({ createConnection: mocks.createConnection }));

class GreetingSocket extends EventEmitter {
	destroyed = false;
	write = mocks.write;
	end = () => {
		process.nextTick(() => this.emit("close"));
	};
	destroy = this.end;
}

const MESSAGE = "MPD command arguments must not contain line breaks or NUL";
const BAD = Command.cmd("add", "a\nshutdown");

describe("Arguments with line breaks or NUL", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.createConnection.mockImplementation(() => {
			const socket = new GreetingSocket();
			process.nextTick(() => socket.emit("data", "OK MPD 0.24.0\n"));
			return socket;
		});
	});

	it.each<[string, (client: Client) => Promise<unknown>]>([
		["sendCommand", (client) => client.sendCommand(BAD)],
		["streamCommand", (client) => client.streamCommand(BAD)],
		["sendCommands", (client) => client.sendCommands(["ping", BAD, "ping"])],
		[
			"streamCommands",
			(client) => client.streamCommands(["ping", BAD, "ping"]),
		],
		["readBinary", (client) => client.readBinary("readpicture", "a\rb")],
	])("%s rejects without writing anything", async (_, run) => {
		const client = await Client.connect({ poolSize: 1 });

		// Twice: the only pooled connection must still be usable after a rejection.
		for (let i = 0; i < 2; i++) {
			await expect(run(client)).rejects.toThrow(new TypeError(MESSAGE));
		}
		expect(mocks.write).not.toHaveBeenCalled();

		await client.disconnect();
	});

	it("Client.connect rejects such a password without connecting", async () => {
		await expect(Client.connect({ password: "a\nshutdown" })).rejects.toThrow(
			new TypeError(MESSAGE),
		);
		expect(mocks.createConnection).not.toHaveBeenCalled();
	});
});
