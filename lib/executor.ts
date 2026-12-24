import type { ReadableStream } from "node:stream/web";
import debugCreator from "debug";
import type { Command } from "./command.js";
import type { Connection, ConnectionPool } from "./connection.js";
import { PACKAGE_NAME } from "./const.js";
import type { ResponseLine } from "./types.js";

const debug = debugCreator(`${PACKAGE_NAME}:executor`);

/**
 * Represents a command item waiting to be executed.
 */
export interface CommandItem {
	/** The MPD command(s) to be executed. Can be a single command string,
	 * a Command object, or an array of either for command lists. */
	commands: string | Command | (string | Command)[];
	/** The resolve function of the Promise associated with this command item.
	 * Called with the response stream upon successful execution. */
	resolve: (data: ReadableStream<ResponseLine>) => void;
	/** The reject function of the Promise associated with this command item.
	 * Called with an error if execution fails. */
	// biome-ignore lint/suspicious/noExplicitAny: built-in Promise reject
	reject: (reason?: any) => void;
}

/**
 * Manages the execution of commands using available connections from a ConnectionPool.
 */
export class CommandExecutor {
	private connectionPool: ConnectionPool;

	/**
	 * Creates a new CommandExecutor instance.
	 * @param connectionPool The connection pool used to acquire connections for sending commands.
	 */
	constructor(connectionPool: ConnectionPool) {
		this.connectionPool = connectionPool;
	}

	/**
	 * Executes a command or a list of commands.
	 *
	 * @param commands The command string(s) or Command object(s) to execute.
	 *                 Use an array for MPD command lists.
	 * @returns A Promise that resolves with a ReadableStream of ResponseLine objects
	 *          representing the MPD server's response, or rejects if an error occurs
	 *          during execution.
	 */
	execute(
		commands: string | Command | (string | Command)[],
	): Promise<ReadableStream<ResponseLine>> {
		return new Promise((resolve, reject) => {
			const item: CommandItem = {
				commands,
				resolve,
				reject,
			};

			queueMicrotask(() => this.processItem(item));
		});
	}

	/**
	 * Runs `fn` with exclusive use of one pooled connection, for operations that
	 * need several commands on the same connection.
	 *
	 * @param fn Receives the connection. It must consume every stream it opens.
	 * @returns A Promise that settles with the outcome of `fn`, after the
	 *          connection has been released.
	 */
	async withConnection<T>(
		fn: (connection: Connection) => Promise<T>,
	): Promise<T> {
		const connection = await this.connectionPool.getConnection();
		try {
			return await fn(connection);
		} finally {
			await this.release(connection);
		}
	}

	private async release(connection: Connection): Promise<void> {
		try {
			await this.connectionPool.releaseConnection(connection);
		} catch (error) {
			debug(`Error releasing connection: ${error.message}`);
		}
	}

	/**
	 * Processes a single item.
	 */
	private async processItem(item: CommandItem): Promise<void> {
		let connection: Connection | undefined;
		try {
			connection = await this.connectionPool.getConnection();

			if (Array.isArray(item.commands)) {
				const result = connection.executeCommands(item.commands);
				item.resolve(result);
			} else {
				const result = connection.executeCommand(item.commands);
				item.resolve(result);
			}
		} catch (error) {
			debug(`Error processing command: ${error.message}`);
			item.reject(error);
		} finally {
			if (connection) {
				await this.release(connection);
			}
			debug("Finished command processing.");
		}
	}
}
