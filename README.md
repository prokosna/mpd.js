# MPD Client for Node.js

[![Build Status](https://github.com/prokosna/mpd.js/actions/workflows/test.yml/badge.svg)](https://github.com/prokosna/mpd.js/actions/workflows/test.yml)

Connect to a [Music Player Daemon](https://musicpd.org) (MPD) server, send commands, and receive events.

This library is a re-write version of the original [mpd.js (mpd2)](https://github.com/cotko/mpd.js) library, fully implemented in TypeScript and leveraging the **Web Streams API**. This design allows for efficient, non-blocking handling of MPD responses with multiple connections, even for large music libraries or playlists.

## Installation

```bash
# from npm registry (recommended)
npm install @prokosna/mpd3
```

The package is also installable directly from GitHub for users that
prefer pinning to a tag:

```bash
npm install github:prokosna/mpd.js#2.0.0
```

## Basic Usage

```typescript
import { Client, Parsers } from "@prokosna/mpd3";

async function main() {
  // Connect to MPD server (defaults to localhost:6600)
  const client = await Client.connect({
    host: "localhost",
    port: 6600,
  });

  try {
    console.log("Connected to MPD!");
    console.log();

    // Get current status - using sendCommand
    const status = await client.sendCommand("status");
    console.log("Status:", status);
    console.log();

    // Get current playlist info as a stream - using streamCommands
    // This is a raw stream of lines fetched from MPD.
    // OK and ACK are handled by stream's end and error events.
    const playlistInfoStream = await client.streamCommands(["playlistinfo"]);
    // Transform the stream into a list of objects
    const playlistInfoListStream = playlistInfoStream.pipeThrough(
      Parsers.transformToList({ delimiterKeys: "file" })
    );
    // Transform the list of objects into a typed list
    const playlistInfoTypedListStream = playlistInfoListStream.pipeThrough(
      Parsers.transformToTyped()
    );
    // Aggregate the list into an array
    const playlistInfo = await Parsers.aggregateToList(
      playlistInfoTypedListStream
    );
    console.log("Playlist Info (Count):", playlistInfo.length); // Result is an array of track objects
    console.log();

    // Other transforms are available in Parsers
    const listAllInfo = await client
      .streamCommand("listallinfo")
      .then((stream) =>
        stream
          .pipeThrough(
            Parsers.transformToListAndAccumulate({
              delimiterKeys: ["directory", "file"],
            })
          )
          .pipeThrough(Parsers.transformToTyped())
      )
      .then(Parsers.aggregateToList);
    console.log("List All Info (Count):", listAllInfo.length); // Result is an array of track objects
    console.log();

    // Get object from stream
    const stats = await client
      .streamCommand("stats")
      .then((stream) => stream.pipeThrough(Parsers.transformToObject()))
      .then(Parsers.takeFirstObject);
    console.log("Stats:", stats);
    console.log();

    // Listen for events
    client.on("system", (subsystem) => {
      console.log(`MPD subsystem changed: ${subsystem}`);
    });

    // Stop track if playlist is not empty
    if (playlistInfo.length > 0) {
      await client.sendCommand("play 0");
      console.log("Playback started.");
    } else {
      console.log("Playlist is empty, cannot start playback.");
    }
    console.log();

    // Keep the script running to listen for events
    console.log("Listening for MPD events... (Press Ctrl+C to exit)");
  } catch (error) {
    console.error("MPD Error:", error);
  } finally {
    process.on("SIGINT", async () => {
      console.log("\nDisconnecting...");
      await client.disconnect();
      console.log("Disconnected from MPD.");
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error("Unhandled error in main:", err);
  process.exit(1);
});
```

## API

### `Client.connect(config?: Config): Promise<Client>`

_Static Method_

Establishes connection(s) to the MPD server and returns a connected `Client` instance. This is the primary way to create a client.

**Options (`Config` type, extends `net.NetConnectOpts`):**

- `host` (string): MPD server hostname (default: `localhost`).
- `port` (number): MPD server port (default: `6600`).
- `password` (string): Optional MPD password.
- `timeout` (number): Connection timeout in milliseconds (default: `5000`).
- `poolSize` (number): Maximum number of connections in the pool (default: `3`).
- `reconnectDelay` (number): Delay in milliseconds between reconnection attempts (default: `5000`).
- `maxRetries` (number): Maximum number of *retry* attempts after a failed connection or a dropped event-monitoring connection. The initial connection attempt is not counted as a retry, so the total number of attempts on the initial path is `1 + maxRetries`. Used for both initial connection and event monitoring reconnection (default: `3`).
- `commandTimeout` (number): Milliseconds a command may wait without receiving any data before its connection is destroyed and the command rejected. Also bounds the reply to an event-connection heartbeat. `0` disables it (default: `30000`).
- `heartbeatInterval` (number): Interval in milliseconds at which the idle event connection is probed with `noidle` (default: `30000`). `0` disables it.
- `binaryReadConcurrency` (number): Maximum number of `readBinary` calls running at once; further calls wait. Each running call holds one pool connection, so the effective limit is capped at `poolSize - 1` to leave room for other commands. With `poolSize: 1`, binary reads and other commands share the only connection. Must be a positive integer (default: `1`).
- `binaryChunkSize` (number): Chunk size in bytes requested with [`binarylimit`](https://mpd.readthedocs.io/en/latest/protocol.html#command-binarylimit) before the first `readBinary` on a connection. Not sent to servers older than MPD 0.22.4. Must be an integer of at least `64` (default: `524288`).
- `keepAlive` / `keepAliveInitialDelay`: Standard `net` options; TCP keepalive is enabled with a `10000` ms initial delay by default.

**Reconnection Behavior:**

The client implements automatic reconnection in two scenarios:

1. **Initial Connection**: If the first attempt of `Client.connect()` fails, it will retry up to `maxRetries` more times with `reconnectDelay` between each attempt. With the default `maxRetries: 3`, this means up to 4 total attempts before rejecting.
2. **Event Monitoring**: If the event monitoring connection drops (used for system events), the client automatically attempts to reconnect up to `maxRetries` times. System events will continue to be emitted after successful reconnection. A `close` event is only emitted after all reconnection attempts have been exhausted.
3. **Unresponsive Server**: A server that disappears without closing its sockets (host power loss, network path change) is detected instead of hanging forever. A command that receives no data for `commandTimeout` rejects and its connection is replaced on the next command, and a failed heartbeat closes the event connection, which then follows the reconnection path in (2).

### Command arguments

Pass the arguments of `Command`, the `uri` of `readBinary` and the `password` option raw. The library quotes them and escapes `\` and `"`. An argument or password containing `\r`, `\n` or `\0` is rejected with a `TypeError`, because a line break ends a command in MPD's protocol.

A command given as a plain string is sent as is, so quoting and escaping it is up to you.

#### Migrating from 2.x

2.x escaped only `"`. If you doubled backslashes yourself to work around that, stop: 3.0.0 escapes them, so pre-escaped values now reach MPD with the extra backslashes. 3.0.0 also rejects arguments and passwords containing line breaks or NUL with a `TypeError`.

The escaping inside an MPD [filter expression](https://mpd.readthedocs.io/en/latest/protocol.html#filters) is a separate layer: keep applying that one, and remove only the level added for the command argument.

### `client.sendCommand(command: string | Command): Promise<string>`

Sends a command to the MPD server.

- **`command`**: The command string (e.g., `'status'`) or a `Command` object.

**Returns:** A `Promise` resolving to the **full response string** aggregated from the server, including the final `OK` line.

### `client.sendCommands(commandList: (string | Command)[]): Promise<string>`

Sends multiple commands as a single [command list](https://mpd.readthedocs.io/en/latest/protocol.html#command-lists) to the MPD server.

- **`commandList`**: An array of command strings or `Command` objects.

**Returns:** A `Promise` resolving to the **full response string** aggregated from the server for the entire command list.

### `client.streamCommand(command: string | Command): Promise<ReadableStream<ResponseLine>>`

Sends a single command and returns the response as a `ReadableStream`.

- **`command`**: The command string or `Command` object.

**Returns:** A `Promise` resolving to a `ReadableStream` where each chunk is a `ResponseLine` object (`{ raw: string }` containing one line of the MPD response, excluding the final `OK`). Useful for processing large responses line by line.

### `client.streamCommands(commandList: (string | Command)[]): Promise<ReadableStream<ResponseLine>>`

Sends multiple commands as a command list and returns the response as a `ReadableStream`.

- **`commandList`**: An array of command strings or `Command` objects.

**Returns:** A `Promise` resolving to a `ReadableStream` of `ResponseLine` objects for the entire command list response.

### `client.readBinary(command: "albumart" | "readpicture", uri: string, options?: { maxBytes?: number }): Promise<BinaryResult | undefined>`

Reads a whole binary object, such as cover art, requesting as many chunks as needed over a single pool connection.

- **`command`**: `'albumart'` (a cover file next to the song) or `'readpicture'` (a picture embedded in the song).
- **`uri`**: The URI of the song. Pass it raw; it is [escaped](#command-arguments) like any `Command` argument.
- **`options.maxBytes`**: Largest object to accept (default: `16777216`).

**Returns:** A `Promise` resolving to `{ data: Buffer, size: number, type?: string }`, or `undefined` if the response has no binary data (e.g. `readpicture` on a song without a picture). `albumart` never reports a `type`.

**Rejects with:**

- `BinaryTooLargeError` (with `size` and `maxBytes`) if the object is larger than `maxBytes`.
- `MpdError` if MPD rejects the command, e.g. `albumart` when no cover file exists, or an unknown command on an old server.
- `Error` if the response is inconsistent, e.g. the object changes while being read.
- `Error` if `client.disconnect()` is called while the read is still waiting for its turn.

`binarylimit` stays applied to a pooled connection after `readBinary` has used it. If you send `albumart` or `readpicture` yourself with `streamCommand`, do not assume a chunk size: repeat with the next `offset` until you have received `size` bytes.

```typescript
const picture = await client.readBinary("readpicture", "artist/album/01.flac");
if (picture) {
  console.log(picture.type, picture.data.length);
}
```

### `client.disconnect(): Promise<void>`

Closes all connections to the MPD server, stops event monitoring, and cleans up resources.

### `client.PROTOCOL_VERSION: string` (Getter)

Returns the MPD protocol version reported by the server during the initial connection.

### `Parsers`

The following parser utilities are exported. They can be imported either
as a `Parsers` namespace object (as shown in the examples above) or
individually as named exports for better tree-shaking:

```typescript
import { Parsers } from "@prokosna/mpd3";
// or
import { transformToList, aggregateToList } from "@prokosna/mpd3";
```

Available utilities:

- `transformToList`
- `transformToListAndAccumulate`
- `transformToObject`
- `transformToTyped`
- `aggregateToList`
- `aggregateToString`
- `takeFirstLineValue`
- `takeFirstObject`
- `takeFirstBinary`
- `takeBinaryResponse` (consumes one binary response and returns `{ size?, type?, data }`, or `undefined` if it has no binary data)

These utility functions are used by `pipeThrough()` or `then()` of `Promise<ReadableStream>`.

## Events

The `Client` class extends Node's [`EventEmitter`](https://nodejs.org/api/events.html#class-eventemitter), so the standard `client.on(...)`, `client.off(...)`, and `client.once(...)` methods are available. Listening on a `system`/`system-<subsystem>` event lazily starts the dedicated MPD idle connection; the connection lives until `client.disconnect()` is called.

- **`system`** (subsystem: string): Emitted when MPD reports a change in one of its subsystems (e.g., `player`, `mixer`, `options`, `playlist`). This event continues to be emitted after automatic reconnection.
- **`system-<subsystem>`** (no payload): Per-subsystem variant, emitted alongside `system`. For example, `client.on("system-player", () => { ... })` fires only when the `player` subsystem changes.
- **`error`** (error: Error): Emitted when a connection or protocol error occurs within the connection pool or event monitoring.
- **`close`** (error?: Error): Emitted when the `disconnect()` method is called, or when the event monitoring connection fails after exhausting all reconnection attempts. If an error is provided, the connection was closed due to that error.
