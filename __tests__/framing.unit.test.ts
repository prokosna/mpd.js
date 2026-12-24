import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { Connection } from "../lib/connection";
import type { ResponseLine } from "../lib/types";

const sockets: EventEmitter[] = [];

vi.mock("node:net", () => ({
	createConnection: () => {
		const socket = Object.assign(new EventEmitter(), { write: vi.fn() });
		sockets.push(socket);
		return socket;
	},
}));

async function connect() {
	const promise = Connection.connect({ host: "localhost", port: 6600 });
	const socket = sockets.at(-1) as EventEmitter;
	socket.emit("data", Buffer.from("OK MPD 0.23.5\n"));
	return { connection: await promise, socket };
}

async function receive(
	chunks: Buffer[],
	commands?: string[],
): Promise<ResponseLine[]> {
	const { connection, socket } = await connect();
	const stream = commands
		? connection.executeCommands(commands)
		: connection.executeCommand("readpicture");
	for (const chunk of chunks) {
		socket.emit("data", chunk);
	}
	const lines: ResponseLine[] = [];
	for await (const line of stream) {
		lines.push(line);
	}
	return lines;
}

const bytes = (...parts: (string | Buffer)[]) =>
	Buffer.concat(parts.map((part) => Buffer.from(part)));

const splitAt = (buffer: Buffer, ...offsets: number[]) =>
	[0, ...offsets].map((start, i) => buffer.subarray(start, offsets[i]));

// Bytes that are invalid UTF-8 or look like protocol framing.
const payload = bytes(
	Buffer.from([0xff, 0xd8, 0x00, 0x0a]),
	"OK\nbinary: 3\nACK [5@0]\n",
	Buffer.from([0xfe, 0x0a]),
);
const header = `size: ${payload.length}\ntype: image/jpeg\nbinary: ${payload.length}\n`;
const response = bytes(header, payload, "\nOK\n");
const expected: ResponseLine[] = [
	{ raw: `size: ${payload.length}` },
	{ raw: "type: image/jpeg" },
	{ raw: `binary: ${payload.length}`, binaryData: payload },
];

describe("Connection binary framing", () => {
	it("reads header, payload and OK from a single chunk", async () => {
		await expect(receive([response])).resolves.toEqual(expected);
	});

	it("reads a payload split across chunks", async () => {
		const start = header.length;
		const chunks = splitAt(response, start, start + 3, start + 9);

		await expect(receive(chunks)).resolves.toEqual(expected);
	});

	it("reads a header line split across chunks", async () => {
		const chunks = splitAt(response, header.length - 4);

		await expect(receive(chunks)).resolves.toEqual(expected);
	});

	it("reads a response fed one byte at a time", async () => {
		const chunks = [...response].map((byte) => Buffer.from([byte]));

		await expect(receive(chunks)).resolves.toEqual(expected);
	});

	it("handles the payload terminator arriving in its own chunk", async () => {
		const end = header.length + payload.length;
		const chunks = splitAt(response, end, end + 1);

		await expect(receive(chunks)).resolves.toEqual(expected);
	});

	it("decodes multi-byte text split across chunks", async () => {
		const text = bytes("Title: 音楽 🎵\nOK\n");
		const chunks = [...text].map((byte) => Buffer.from([byte]));

		await expect(receive(chunks)).resolves.toEqual([{ raw: "Title: 音楽 🎵" }]);
	});

	it.each([
		["a single chunk", [bytes("size: 0\nbinary: 0\n\nOK\n")]],
		[
			"split chunks",
			[bytes("size: 0\nbinary: 0\n"), bytes("\n"), bytes("OK\n")],
		],
	])("reads a zero-length payload from %s", async (_, chunks) => {
		await expect(receive(chunks)).resolves.toEqual([
			{ raw: "size: 0" },
			{ raw: "binary: 0", binaryData: Buffer.alloc(0) },
		]);
	});

	it("reads several binary responses of a command list", async () => {
		const list = bytes(
			"binary: 3\n",
			"a\nb",
			"\nlist_OK\nbinary: 0\n\nlist_OK\nbinary: 2\n\n\n\nlist_OK\nOK\n",
		);

		await expect(receive([list], ["a", "b", "c"])).resolves.toEqual([
			{ raw: "binary: 3", binaryData: bytes("a\nb") },
			{ raw: "list_OK" },
			{ raw: "binary: 0", binaryData: Buffer.alloc(0) },
			{ raw: "list_OK" },
			{ raw: "binary: 2", binaryData: bytes("\n\n") },
			{ raw: "list_OK" },
		]);
	});

	it("gives the same lines wherever a mixed response is split", async () => {
		const mixed = bytes(
			"Title: binary: 3\nArtist: 音楽\nbinary: 3\nOK\n\nlist_OK\n",
			"Title: a\nbinary: 0\n\nlist_OK\nOK\n",
		);
		const lines: ResponseLine[] = [
			{ raw: "Title: binary: 3" },
			{ raw: "Artist: 音楽" },
			{ raw: "binary: 3", binaryData: bytes("OK\n") },
			{ raw: "list_OK" },
			{ raw: "Title: a" },
			{ raw: "binary: 0", binaryData: Buffer.alloc(0) },
			{ raw: "list_OK" },
		];

		for (let offset = 1; offset < mixed.length; offset++) {
			await expect(
				receive(splitAt(mixed, offset), ["a", "b"]),
			).resolves.toEqual(lines);
		}
	});

	it("ignores whatever follows OK in the same chunk", async () => {
		await expect(receive([bytes("a: 1\nOK\nb: 2\n")])).resolves.toEqual([
			{ raw: "a: 1" },
		]);
	});
});
