export type Version = [major: number, minor: number, patch: number];

const VERSION_REGEX = /^(\d+)\.(\d+)(?:\.(\d+))?$/;

/**
 * Compares a version string as reported by MPD against a minimum.
 * Returns false if the string cannot be parsed.
 */
export function isVersionAtLeast(version: string, minimum: Version): boolean {
	const match = version.match(VERSION_REGEX);
	if (!match) {
		return false;
	}
	for (let i = 0; i < minimum.length; i++) {
		const part = Number(match[i + 1] ?? 0);
		if (part !== minimum[i]) {
			return part > minimum[i];
		}
	}
	return true;
}
