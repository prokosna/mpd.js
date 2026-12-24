import { describe, expect, it } from "vitest";
import { isVersionAtLeast } from "../lib/version";

describe("isVersionAtLeast", () => {
	it.each([
		["0.22.4", true],
		["0.22.11", true],
		["0.23", true],
		["0.23.5", true],
		["1.0.0", true],
		["0.22.3", false],
		["0.22", false],
		["0.9.99", false],
		["unknown", false],
		["", false],
		["0.23.x", false],
	])("compares %j against 0.22.4", (version, expected) => {
		expect(isVersionAtLeast(version, [0, 22, 4])).toBe(expected);
	});
});
