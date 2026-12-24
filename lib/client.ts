import { EventEmitter } from "node:events";
import type * as net from "node:net";
import os from "node:os";
import type { ReadableStream } from "node:stream/web";
import debugCreator from "debug";
import { type BinaryCommand, readBinaryObject } from "./binary.js";
import type { Command } from "./command.js";
import { ConnectionPool } from "./connection.js";
import { OK, PACKAGE_NAME } from "./const.js";
import { EventManager } from "./event.js";
import { CommandExecutor } from "./executor.js";
import { Parsers } from "./parsers.js";
import { escapeArg } from "./parserUtils.js";
import { Semaphore } from "./semaphore.js";
import type { BinaryResult, ResponseLine } from "./types.js";

const debug = debugCreator(`${PACKAGE_NAME}:client`);

/**
 * Configuration options for the MPD client.
 * Inherits options from `net.NetConnectOpts`.
 */
export type Config = net.NetConnectOpts & {
	/** Size of the connection pool. Defaults to 3. */
	poolSize?: number;
	/** Delay in milliseconds before attempting to reconnect. Defaults to 5000. */
	reconnectDelay?: number;
	/**
	 * Maximum number of *retry* attempts after a failed connection or a
	 * dropped event-monitoring connection. The initial attempt is not
	 * counted, so the total number of attempts on the initial connection
	 * path is `1 + maxRetries`. Defaults to 3.
	 */
	maxRetries?: number;
	/** MPD server password. */
	password?: string;
	/**
	 * Milliseconds a command may wait without receiving any data before its
	 * connection is considered dead and destroyed. Also bounds the reply to
	 * an event-connection heartbeat. `0` disables it. Defaults to 30000.
	 */
	commandTimeout?: number;
	/**
	 * Interval in milliseconds at which the idle event connection is probed
	 * with `noidle`. `0` disables it. Defaults to 30000.
	 */
	heartbeatInterval?: number;
	/**
	 * Maximum number of `readBinary` calls running at once, each holding one
	 * pool connection. Capped at `poolSize - 1` so other commands are not
	 * blocked; with `poolSize: 1` they share the only connection. Defaults to 1.
	 */
	binaryReadConcurrency?: number;
	/**
	 * Chunk size in bytes requested with `binarylimit` on MPD 0.22.4 or later.
	 * At least 64. Defaults to 524288.
	 */
	binaryChunkSize?: number;
};

/**
 * Applies default values to the configuration object if they are not set.
 * Reads defaults from environment variables (MPD_HOST, MPD_PORT, MPD_TIMEOUT)
 * or uses hardcoded values. Expands `~` in the path if provided.
 * @param config - The configuration object.
 * @returns The configuration object with defaults applied.
 */
function applyDefaultValuesIfNotSet(config: Config): Config {
	const out: Config = { ...config };
	if ("path" in out) {
		if (out.path.startsWith("~")) {
			out.path = out.path.replace(/^~/, os.homedir());
		}
	} else {
		out.host ??= process.env.MPD_HOST || "localhost";
		out.port ??= Number(process.env.MPD_PORT) || 6600;
	}
	out.timeout ??= Number(process.env.MPD_TIMEOUT) || 5000;
	out.poolSize ??= 3;
	out.reconnectDelay ??= 5000;
	out.maxRetries ??= 3;
	out.commandTimeout ??= 30000;
	out.heartbeatInterval ??= 30000;
	out.keepAlive ??= true;
	out.keepAliveInitialDelay ??= 10000;
	out.binaryReadConcurrency ??= 1;
	out.binaryChunkSize ??= 512 * 1024;
	return out;
}

function validateBinaryConfig(config: Config): void {
	const { binaryReadConcurrency, binaryChunkSize } = config;
	if (!Number.isInteger(binaryReadConcurrency) || binaryReadConcurrency < 1) {
		throw new RangeError(
			`binaryReadConcurrency must be a positive integer: ${binaryReadConcurrency}`,
		);
	}
	if (!Number.isInteger(binaryChunkSize) || binaryChunkSize < 64) {
		throw new RangeError(
			`binaryChunkSize must be an integer of at least 64: ${binaryChunkSize}`,
		);
	}
}

/**
 * Main client class for interacting with an MPD server.
 * Manages connections, command queuing, and event handling.
 * Emits events based on MPD system updates (e.g., 'system-player').
 */
export class Client extends EventEmitter {
	private connectionPool: ConnectionPool;
	private commandExecutor: CommandExecutor;
	private eventManager: EventManager;
	private binaryReads: Semaphore;
	private binaryChunkSize: number;
	private mpdVersion = "unknown";

	/**
	 * Private constructor. Use MpdClient.connect() to create instances.
	 * @param config - The client configuration.
	 */
	private constructor(config: Config) {
		super();
		this.connectionPool = new ConnectionPool(config);
		this.commandExecutor = new CommandExecutor(this.connectionPool);
		this.eventManager = new EventManager(this, this.connectionPool, config);
		this.binaryReads = new Semaphore(
			Math.min(
				config.binaryReadConcurrency ?? 1,
				Math.max(1, (config.poolSize ?? 3) - 1),
			),
		);
		this.binaryChunkSize = config.binaryChunkSize ?? 512 * 1024;

		this.on("newListener", (event: string | symbol) => {
			if (typeof event !== "string") return;
			if (event !== "system" && !event.startsWith("system-")) return;
			void this.eventManager.startMonitoring();
		});
	}

	/**
	 * Creates and connects an MpdClient instance.
	 * Initializes connection pool and command queue.
	 * @param config - The client configuration.
	 * @returns A promise that resolves with the connected MpdClient instance.
	 * @throws {Error} If the connection or initial setup fails after all retry attempts.
	 */
	static async connect(config: Config): Promise<Client> {
		debug("Connecting...");
		const appliedConfig = applyDefaultValuesIfNotSet(config);
		validateBinaryConfig(appliedConfig);
		if (appliedConfig.password !== undefined) {
			// Fails here so that an invalid password is not retried.
			escapeArg(appliedConfig.password);
		}
		const client = new Client(appliedConfig);
		debug("Client instance created.");

		const maxRetries = appliedConfig.maxRetries ?? 3;
		const reconnectDelay = appliedConfig.reconnectDelay ?? 5000;
		let lastError: Error | undefined;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			try {
				const connection =
					await client.connectionPool.createDedicatedConnection();
				client.mpdVersion = connection.getMpdVersion();
				debug(
					"Successfully connected to MPD server, version: %s",
					client.mpdVersion,
				);
				await connection.disconnect();
				return client;
			} catch (error) {
				lastError = error as Error;
				debug(
					`Connection attempt ${attempt + 1}/${maxRetries + 1} failed:`,
					error,
				);

				if (attempt < maxRetries) {
					debug(`Retrying in ${reconnectDelay}ms...`);
					await new Promise((resolve) => setTimeout(resolve, reconnectDelay));
				}
			}
		}

		debug("All connection attempts failed.");
		throw (
			lastError ||
			new Error(
				`Failed to connect to MPD server after ${maxRetries + 1} attempts`,
			)
		);
	}

	/**
	 * Sends a single command to the MPD server and aggregates the response to a string.
	 * @param command - The command string or Command object.
	 * @returns A promise that resolves with the full response string (including the final 'OK').
	 */
	async sendCommand(command: string | Command): Promise<string> {
		debug("Sending command: %o", command);
		return this.commandExecutor
			.execute(command)
			.then(Parsers.aggregateToString)
			.then((str) => [str, OK].filter(Boolean).join("\n"));
	}

	/**
	 * Sends multiple commands as a command list and aggregates the response to a string.
	 * @param commandList - An array of command strings or Command objects.
	 * @returns A promise that resolves with the full response string (including the final 'OK' or error).
	 */
	async sendCommands(commandList: (string | Command)[]): Promise<string> {
		debug("Sending commands: %o", commandList);
		return this.commandExecutor
			.execute(commandList)
			.then(Parsers.aggregateToString)
			.then((str) => [str, OK].filter(Boolean).join("\n"));
	}

	/**
	 * Sends a single command and returns the response as a ReadableStream.
	 * Each chunk in the stream corresponds to a ResponseLine.
	 * @param command - The command string or Command object.
	 * @returns A promise that resolves with a ReadableStream of ResponseLine objects.
	 */
	async streamCommand(
		command: string | Command,
	): Promise<ReadableStream<ResponseLine>> {
		debug("Streaming command: %o", command);
		return this.commandExecutor.execute(command);
	}

	/**
	 * Sends multiple commands as a command list and returns the response as a ReadableStream.
	 * Each chunk in the stream corresponds to a ResponseLine.
	 * @param commandList - An array of command strings or Command objects.
	 * @returns A promise that resolves with a ReadableStream of ResponseLine objects.
	 */
	async streamCommands(
		commandList: (string | Command)[],
	): Promise<ReadableStream<ResponseLine>> {
		debug("Streaming commands: %o", commandList);
		return this.commandExecutor.execute(commandList);
	}

	/**
	 * Reads a whole binary object, requesting as many chunks as needed over a
	 * single pool connection.
	 * @param command - `albumart` or `readpicture`.
	 * @param uri - URI of the song.
	 * @param options - `maxBytes` limits the object size (default 16 MiB).
	 * @returns A promise that resolves with the object, or undefined if the
	 *   response has no binary data (e.g. a file without an embedded picture).
	 * @throws {BinaryTooLargeError} If the object exceeds `maxBytes`.
	 * @throws {MpdError} If MPD rejects the command.
	 */
	async readBinary(
		command: BinaryCommand,
		uri: string,
		options?: { maxBytes?: number },
	): Promise<BinaryResult | undefined> {
		debug("Reading binary: %s %s", command, uri);
		return this.binaryReads.run(() =>
			this.commandExecutor.withConnection((connection) =>
				readBinaryObject(connection, command, uri, {
					chunkSize: this.binaryChunkSize,
					maxBytes: options?.maxBytes,
				}),
			),
		);
	}

	/**
	 * Disconnects the client, stopping event monitoring and closing all connections in the pool.
	 * Emits a 'close' event.
	 */
	async disconnect(): Promise<void> {
		debug("Disconnecting...");

		// A queued read would otherwise open a new connection after the pool closed.
		this.binaryReads.rejectWaiting(new Error("Client was disconnected."));

		try {
			await this.eventManager.stopMonitoring();
			debug("Event monitoring stopped.");
		} catch (error) {
			debug("Error stopping event monitoring: %o", error);
		}

		try {
			await this.connectionPool.disconnectAll();
			debug("Connections disconnected.");
		} catch (error) {
			debug("Error disconnecting connections: %o", error);
		}

		this.emit("close");

		debug("Disconnected.");
	}

	/**
	 * Gets the MPD protocol version reported by the server upon connection.
	 */
	get PROTOCOL_VERSION(): string {
		return this.mpdVersion;
	}
}
