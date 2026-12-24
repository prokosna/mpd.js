export const PACKAGE_NAME = "mpd3";
export const OK = "OK";
export const ACK_PREFIX = "ACK ";
export const CHANGED_EVENT_PREFIX = "changed: ";
export const EVENT_CONNECTION_AVAILABLE = "available";

// The 'binary: <length>' header. Every line matching the regex contains the
// prefix, which is what lets the parser search raw bytes for headers.
export const BINARY_HEADER_PREFIX = "binary: ";
export const BINARY_HEADER_REGEX = /^binary: (\d+)$/;
