import { Client } from "./client.js";
import { Command } from "./command.js";
import { BinaryTooLargeError, MpdError } from "./error.js";
import type {
	BinaryResponse,
	BinaryResult,
	MpdTypedObject,
	ParsedAudio,
	ParsedRange,
	ParsedTime,
	ResponseLine,
} from "./types.js";

export default Client;
export type { BinaryCommand } from "./binary.js";
export type { ListParserOptions, ObjectParsingOptions } from "./parsers.js";
export {
	aggregateToList,
	aggregateToString,
	Parsers,
	takeBinaryResponse,
	takeFirstBinary,
	takeFirstLineValue,
	takeFirstObject,
	transformToList,
	transformToListAndAccumulate,
	transformToObject,
	transformToTyped,
} from "./parsers.js";
export type {
	BinaryResponse,
	BinaryResult,
	MpdTypedObject,
	ParsedAudio,
	ParsedRange,
	ParsedTime,
	ResponseLine,
};
export { BinaryTooLargeError, Client, Command, MpdError };
