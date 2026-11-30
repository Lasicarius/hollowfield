/**
 * Reading the region list and the other addresses a deployment is given in its
 * environment. Pure functions with no imports, so the container's start script
 * (deploy/prepare-client.ts) checks the same values the same way as the server.
 *
 * Every value here ends up in a page or in JSON a client reads, so anything
 * that does not fit the expected shape is refused as a whole, never repaired.
 */

export interface RegionEntry {
    readonly id: string
    readonly name: string
    readonly flag?: string
    /** Base URL (origin) of that region's main server. */
    readonly apiUrl: string
}

/** Most regions `REGIONS` may list. */
export const maxRegions = 12;

/** A region id: lower-case letters, digits and `-`, 1 to 16 characters. */
export function isRegionId(value: unknown): value is string {
    return typeof value === "string" && /^[a-z0-9-]{1,16}$/.test(value);
}

/**
 * An address a browser can call: `http` or `https`, a host name and an
 * optional port, with no path, query, user or anything else. A trailing slash
 * is removed first. Undefined when the value is not one.
 */
export function plainOrigin(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim().replace(/\/$/, "");
    return /^https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?$/.test(trimmed) ? trimmed : undefined;
}

/**
 * Text shown to players (a region's name or flag): 1 to `max` characters,
 * none of them a control character or one that could start markup or break
 * out of a quoted value.
 */
function isShownText(value: unknown, max: number): value is string {
    if (typeof value !== "string" || value.length === 0 || value.length > max) return false;
    if (value.trim() !== value || /[<>&"'`\\]/.test(value)) return false;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f || (code >= 0x2028 && code <= 0x2029)) return false;
    }
    return true;
}

/** A flag shown before a region's name (usually an emoji flag): at most 16 characters. */
export function isRegionFlag(value: unknown): value is string {
    return isShownText(value, 16);
}

/** A region's name as players see it: at most 32 characters without markup. */
export function isRegionName(value: unknown): value is string {
    return isShownText(value, 32);
}

export type Parsed<T> = { readonly value: T } | { readonly problem: string };

/**
 * Reads `REGIONS`: a JSON array of `{ "id", "name", "apiUrl", "flag"? }`, at
 * most {@link maxRegions} entries with distinct ids. Any problem rejects the
 * whole value, with a short description of the first one found.
 */
export function parseRegions(raw: string): Parsed<RegionEntry[]> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { problem: "not valid JSON" };
    }
    if (!Array.isArray(parsed)) return { problem: "not a JSON array" };
    if (parsed.length > maxRegions) return { problem: `${parsed.length} entries, at most ${maxRegions} allowed` };

    const regions: RegionEntry[] = [];
    const ids = new Set<string>();
    for (const [index, entry] of parsed.entries()) {
        const where = `entry ${index + 1}`;
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return { problem: `${where} is not an object` };
        const { id, name, apiUrl, flag, ...rest } = entry as Record<string, unknown>;
        const unknown = Object.keys(rest);
        if (unknown.length) return { problem: `${where} has an unknown field "${unknown[0].slice(0, 20)}"` };
        if (!isRegionId(id)) return { problem: `${where}: id must be 1 to 16 of a-z, 0-9 and -` };
        if (ids.has(id)) return { problem: `${where}: id "${id}" is listed twice` };
        if (!isRegionName(name)) return { problem: `${where}: name must be 1 to 32 characters without markup or control characters` };
        const origin = plainOrigin(apiUrl);
        if (origin === undefined) return { problem: `${where}: apiUrl must be an http or https origin with no path` };
        if (flag !== undefined && !isRegionFlag(flag)) return { problem: `${where}: flag must be 1 to 16 characters without markup` };
        ids.add(id);
        regions.push(flag === undefined ? { id, name, apiUrl: origin } : { id, name, flag, apiUrl: origin });
    }
    return { value: regions };
}
