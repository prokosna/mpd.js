import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client, type Config } from "../lib/client";
import { BinaryTooLargeError, MpdError } from "../lib/error";

type Reply = (command: string, socket: FakeSocket) => void;

class FakeSocket extends EventEmitter {
	destroyed = false;
	readonly commands: string[] = [];

	write(data: string, _encoding: string, callback?: (err?: Error) => void) {
		const command = data.trimEnd();
		this.commands.push(command);
		callback?.();
		setImmediate(() => server.reply(command, this));
	}

	end() {
		this.destroyed = true;
		setImmediate(() => this.emit("close"));
	}

	send(...parts: (string | Buffer)[]) {
		this.emit("data", Buffer.concat(parts.map((part) => Buffer.from(part))));
	}
}

const server = {
	version: "0.23.5",
	sockets: [] as FakeSocket[],
	reply: (() => {}) as Reply,
	commands(): string[] {
		return this.sockets.flatMap((socket) => socket.commands);
	},
};

vi.mock("node:net", () => ({
	createConnection: () => {
		const socket = new FakeSocket();
		server.sockets.push(socket);
		setImmediate(() => socket.send(`OK MPD ${server.version}\n`));
		return socket;
	},
}));

const picture = Buffer.from("0123456789");

function chunk(
	socket: FakeSocket,
	data: Buffer,
	size: number | undefined,
	type?: string,
) {
	socket.send(
		size === undefined ? "" : `size: ${size}\n`,
		type === undefined ? "" : `type: ${type}\n`,
		`binary: ${data.length}\n`,
		data,
		"\nOK\n",
	);
}

/** Serves `picture` in chunks of four bytes and answers OK to anything else. */
const servePicture: Reply = (command, socket) => {
	const match = command.match(/^(?:albumart|readpicture) .* "(\d+)"$/);
	if (!match) {
		socket.send("OK\n");
		return;
	}
	const offset = Number(match[1]);
	chunk(
		socket,
		picture.subarray(offset, offset + 4),
		picture.length,
		"image/png",
	);
};

const connect = (config: Partial<Config> = {}) =>
	Client.connect({
		host: "localhost",
		port: 6600,
		maxRetries: 0,
		...config,
	} as Config);

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("Client.readBinary", () => {
	beforeEach(() => {
		server.version = "0.23.5";
		server.sockets = [];
		server.reply = servePicture;
	});

	it("assembles an object from several chunks on one connection", async () => {
		const client = await connect({ binaryChunkSize: 4096 });

		await expect(
			client.readBinary("readpicture", 'a "b".flac'),
		).resolves.toEqual({
			data: picture,
			size: picture.length,
			type: "image/png",
		});

		expect(server.commands()).toEqual([
			'binarylimit "4096"',
			'readpicture "a \\"b\\".flac" "0"',
			'readpicture "a \\"b\\".flac" "4"',
			'readpicture "a \\"b\\".flac" "8"',
		]);
		// The handshake probe of Client.connect plus one pooled connection.
		expect(server.sockets).toHaveLength(2);
	});

	it("leaves type undefined when the server never sends one", async () => {
		server.reply = (_, socket) => chunk(socket, picture, picture.length);
		const client = await connect();

		const result = await client.readBinary("albumart", "a.flac");

		expect(result?.type).toBeUndefined();
	});

	it("returns undefined when there is no picture", async () => {
		server.reply = (_, socket) => socket.send("OK\n");
		const client = await connect();

		await expect(
			client.readBinary("readpicture", "a.flac"),
		).resolves.toBeUndefined();
	});

	it("rejects an object over maxBytes without fetching more", async () => {
		const client = await connect();

		const error = await client
			.readBinary("readpicture", "a.flac", { maxBytes: 9 })
			.catch((e) => e);

		expect(error).toBeInstanceOf(BinaryTooLargeError);
		expect(error).toMatchObject({ size: 10, maxBytes: 9 });
		expect(
			server.commands().filter((c) => c.startsWith("readpicture")),
		).toHaveLength(1);
	});

	it("applies a default limit of 16 MiB", async () => {
		server.reply = (_, socket) => chunk(socket, picture, 16 * 1024 * 1024 + 1);
		const client = await connect();

		await expect(client.readBinary("albumart", "a.flac")).rejects.toThrow(
			BinaryTooLargeError,
		);
	});

	it("rejects a first response without a size", async () => {
		server.reply = (_, socket) => chunk(socket, picture, undefined);
		const client = await connect();

		await expect(client.readBinary("albumart", "a.flac")).rejects.toThrow(
			"reported no size",
		);
	});

	it.each([
		["a different size", (s: FakeSocket) => chunk(s, picture, 11), "changed"],
		["no binary line", (s: FakeSocket) => s.send("OK\n"), "changed"],
		[
			"no bytes",
			(s: FakeSocket) => chunk(s, Buffer.alloc(0), 10),
			"returned no data",
		],
		["too many bytes", (s: FakeSocket) => chunk(s, picture, 10), "more than"],
	])("rejects a later chunk with %s", async (_, later, message) => {
		server.reply = (command, socket) => {
			if (command.endsWith('"0"')) {
				chunk(socket, picture.subarray(0, 4), 10);
			} else if (command.startsWith("albumart")) {
				later(socket);
			} else {
				socket.send("OK\n");
			}
		};
		const client = await connect();

		await expect(client.readBinary("albumart", "a.flac")).rejects.toThrow(
			message,
		);
	});

	it("rejects with MpdError on ACK and reuses the connection", async () => {
		server.reply = (command, socket) =>
			socket.send(
				command.startsWith("albumart")
					? "ACK [50@0] {albumart} No file exists\n"
					: "OK\n",
			);
		const client = await connect({ poolSize: 1 });

		const error = await client.readBinary("albumart", "a.flac").catch((e) => e);

		expect(error).toBeInstanceOf(MpdError);
		expect(error).toMatchObject({ errno: 50, code: "NO_EXIST" });
		await expect(client.sendCommand("ping")).resolves.toBe("OK");
		expect(server.sockets).toHaveLength(2);
	});

	it("releases the connection after success", async () => {
		const client = await connect({ poolSize: 1 });

		await client.readBinary("readpicture", "a.flac");

		await expect(client.sendCommand("ping")).resolves.toBe("OK");
		expect(server.sockets).toHaveLength(2);
	});

	it("sends binarylimit only once per connection", async () => {
		const client = await connect();

		await client.readBinary("readpicture", "a.flac");
		await client.readBinary("readpicture", "a.flac");

		expect(
			server.commands().filter((c) => c.startsWith("binarylimit")),
		).toEqual(['binarylimit "524288"']);
	});

	it.each([
		"0.22.3",
		"0.21.26",
		"unknown",
	])("does not send binarylimit to version %s", async (version) => {
		server.version = version;
		const client = await connect();

		await client.readBinary("readpicture", "a.flac");

		expect(
			server.commands().filter((c) => c.startsWith("binarylimit")),
		).toEqual([]);
	});

	it("queues a second read while ordinary commands keep running", async () => {
		let finishFirst: (() => void) | undefined;
		server.reply = (command, socket) => {
			if (command.startsWith('readpicture "first"')) {
				finishFirst = () => chunk(socket, picture, picture.length);
			} else if (command.startsWith("readpicture")) {
				chunk(socket, picture, picture.length);
			} else {
				socket.send("OK\n");
			}
		};
		const client = await connect({ poolSize: 2 });

		const first = client.readBinary("readpicture", "first");
		const second = client.readBinary("readpicture", "second");
		await tick();

		await expect(client.sendCommand("ping")).resolves.toBe("OK");
		expect(server.commands()).not.toContain('readpicture "second" "0"');

		finishFirst?.();
		await expect(first).resolves.toMatchObject({ size: 10 });
		await expect(second).resolves.toMatchObject({ size: 10 });
	});

	it("runs reads in parallel up to binaryReadConcurrency", async () => {
		server.reply = (command, socket) => {
			if (command.startsWith("binarylimit")) socket.send("OK\n");
		};
		const client = await connect({ binaryReadConcurrency: 2 });

		for (const uri of ["a", "b", "c"]) {
			client.readBinary("readpicture", uri).catch(() => {});
		}
		await tick();

		expect(
			server.commands().filter((c) => c.startsWith("readpicture")),
		).toHaveLength(2);
		await client.disconnect();
	});

	it("rejects queued reads on disconnect without reconnecting", async () => {
		server.reply = () => {};
		server.version = "unknown";
		const client = await connect();

		const first = client.readBinary("readpicture", "a").catch((e) => e);
		const second = client.readBinary("readpicture", "b").catch((e) => e);
		await tick();
		await client.disconnect();

		await expect(first).resolves.toBeInstanceOf(Error);
		await expect(second).resolves.toMatchObject({
			message: "Client was disconnected.",
		});
		expect(server.sockets).toHaveLength(2);
	});

	it("does not start a queued read while event monitoring is stopping", async () => {
		let finishFirst: (() => void) | undefined;
		server.version = "unknown";
		server.reply = (command, socket) => {
			if (command === 'readpicture "a" "0"') {
				finishFirst = () => chunk(socket, picture, picture.length);
			} else if (command === "noidle") {
				finishFirst?.();
			}
		};
		const client = await connect();
		client.on("system", () => {});

		const first = client.readBinary("readpicture", "a");
		const second = client.readBinary("readpicture", "b").catch((e) => e);
		await tick();
		await client.disconnect();

		await expect(first).resolves.toMatchObject({ size: 10 });
		await expect(second).resolves.toMatchObject({
			message: "Client was disconnected.",
		});
		expect(server.commands()).not.toContain('readpicture "b" "0"');
	});

	it.each([
		[{ poolSize: 3, binaryReadConcurrency: 5 }, 2],
		[{ poolSize: 2, binaryReadConcurrency: 2 }, 1],
		[{ poolSize: 1, binaryReadConcurrency: 2 }, 1],
	])("caps concurrent reads for %o at %i", async (config, expected) => {
		server.version = "unknown";
		server.reply = () => {};
		const client = await connect(config);

		for (const uri of ["a", "b", "c"]) {
			client.readBinary("readpicture", uri).catch(() => {});
		}
		await tick();

		expect(server.commands()).toHaveLength(expected);
		await client.disconnect();
	});

	it.each([
		{ binaryReadConcurrency: 0 },
		{ binaryReadConcurrency: -1 },
		{ binaryReadConcurrency: 1.5 },
		{ binaryReadConcurrency: Number.NaN },
		{ binaryChunkSize: 63 },
		{ binaryChunkSize: 64.5 },
		{ binaryChunkSize: Number.NaN },
	])("refuses to connect with %o", async (config) => {
		await expect(connect(config)).rejects.toThrow(
			`${Object.keys(config)[0]} must be`,
		);
		expect(server.sockets).toHaveLength(0);
	});

	it("accepts the smallest binaryChunkSize", async () => {
		const client = await connect({ binaryChunkSize: 64 });

		await client.readBinary("readpicture", "a.flac");

		expect(server.commands()).toContain('binarylimit "64"');
	});
});
