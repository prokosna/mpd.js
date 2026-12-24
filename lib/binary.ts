import { Command } from "./command.js";
import type { Connection } from "./connection.js";
import { BinaryTooLargeError } from "./error.js";
import { aggregateToString, takeBinaryResponse } from "./parsers.js";
import { escapeArg } from "./parserUtils.js";
import type { BinaryResult } from "./types.js";
import { isVersionAtLeast } from "./version.js";

/** MPD commands that return an object in chunks, addressed by offset. */
export type BinaryCommand = "albumart" | "readpicture";

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

async function applyBinaryLimit(
	connection: Connection,
	chunkSize: number,
): Promise<void> {
	if (
		connection.binaryLimitApplied ||
		!isVersionAtLeast(connection.getMpdVersion(), [0, 22, 4])
	) {
		return;
	}
	await aggregateToString(
		connection.executeCommand(Command.cmd("binarylimit", chunkSize)),
	);
	connection.binaryLimitApplied = true;
}

/**
 * Reads a whole binary object over one connection.
 * @internal Use `Client.readBinary`.
 */
export async function readBinaryObject(
	connection: Connection,
	command: BinaryCommand,
	uri: string,
	options: { chunkSize: number; maxBytes?: number },
): Promise<BinaryResult | undefined> {
	const { chunkSize, maxBytes = DEFAULT_MAX_BYTES } = options;
	// Rejects an invalid URI before `binarylimit` is written.
	escapeArg(uri);
	await applyBinaryLimit(connection, chunkSize);

	const readChunk = (offset: number) =>
		takeBinaryResponse(
			connection.executeCommand(Command.cmd(command, uri, offset)),
		);

	let chunk = await readChunk(0);
	if (chunk === undefined) {
		return undefined;
	}
	const { size } = chunk;
	if (size === undefined) {
		throw new Error(`MPD reported no size for ${command} "${uri}"`);
	}
	if (size > maxBytes) {
		throw new BinaryTooLargeError(size, maxBytes);
	}

	const chunks: Buffer[] = [];
	let type: string | undefined;
	let offset = 0;
	for (;;) {
		chunks.push(chunk.data);
		offset += chunk.data.length;
		type ??= chunk.type;
		if (offset >= size) {
			break;
		}
		if (chunk.data.length === 0) {
			throw new Error(
				`${command} "${uri}" returned no data at offset ${offset} of ${size}`,
			);
		}
		chunk = await readChunk(offset);
		if (chunk === undefined || chunk.size !== size) {
			throw new Error(`${command} "${uri}" changed while being read`);
		}
	}
	if (offset > size) {
		throw new Error(
			`${command} "${uri}" returned ${offset} bytes, more than its size ${size}`,
		);
	}

	return { data: Buffer.concat(chunks), size, type };
}
