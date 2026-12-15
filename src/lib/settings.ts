import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Shape of `.restless/settings.json` — created and owned by the `api` CLI
 * (`npx restless init`). See `install.md` for the full schema.
 */
/**
 * Additional redaction lists for this specific API. Merged with the SDK's
 * built-in defaults (see `src/lib/redact.ts`). Populated by the `api/`
 * setup tool after scanning code + OAS for auth mechanisms, and extensible
 * by hand.
 */
export interface RedactSettings {
  headers?: string[];
  bodyKeys?: string[];
  queryParams?: string[];
}

export interface ApiSettings {
  version: number;
  apis: Array<{
    id: string;
    name: string;
    rootDir?: string;
    oasFile?: string;
    framework?: string;
    language?: string;
    baseUrl?: string;
    internal?: boolean;
    lastSyncedAt?: string;
    requestIdPrefix?: string;
    /** The Restless-side project ID this API maps to. Each API in a
     * monorepo gets its own project, so this lives here, not at the root. */
    projectId?: string;
    redact?: RedactSettings;
    /** Validated at runtime by `normalizeSampling`, so typed loosely here. */
    sampling?: unknown;
    /** `{ bodies: false }` uploads no bodies (CONTRACT.md section 12.2). */
    capture?: unknown;
  }>;
}

export interface ApiEntry {
  id: string;
  name: string;
  requestIdPrefix?: string;
  redact?: RedactSettings;
  sampling?: unknown;
  capture?: unknown;
}

/**
 * Walk up from `startDir` looking for `.restless/settings.json`, the same way
 * tsconfig / package.json resolution works. Returns null if none is found
 * before we hit the filesystem root.
 */
function findSettingsFile(startDir: string): string | null {
  let dir = resolve(startDir);
  // Bounded loop — stop when dirname no longer changes (we're at /)
  while (true) {
    const candidate = join(dir, ".restless", "settings.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const JSON_WHITESPACE = new Set([" ", "\t", "\n", "\r"]);
/** A comma right after one of these (or at the start) follows no value. */
const NO_VALUE_BEFORE = new Set(["", "{", "[", ",", ":"]);

/**
 * Drop each trailing comma: one that follows a value and is followed, after
 * optional JSON whitespace, by `}` or `]` (CONTRACT.md CONFIG-016). Text
 * inside strings is never touched. Everything else is left for `JSON.parse`
 * to accept or reject, so this stays a filter and never becomes a parser.
 */
export function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let lastSignificant = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === ",") {
      let next = i + 1;
      while (JSON_WHITESPACE.has(text[next]!)) next++;
      const closes = text[next] === "}" || text[next] === "]";
      if (closes && !NO_VALUE_BEFORE.has(lastSignificant)) continue;
    }
    if (ch === '"') inString = true;
    if (!JSON_WHITESPACE.has(ch)) lastSignificant = ch;
    out += ch;
  }
  return out;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse the text of a settings file. People edit it by hand, so a trailing
 * comma is tolerated (CONFIG-016). Text that still does not parse, or does
 * not have the shape CONFIG-017 requires, is `null`. Never throws.
 */
export function parseSettingsText(text: string): ApiSettings | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripTrailingCommas(text));
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const { apis } = parsed;
  if (apis !== undefined && !(Array.isArray(apis) && apis.every(isObject))) {
    return null;
  }
  // Checked above as far as CONFIG-017 goes; fields inside an entry are
  // validated where they are used (redact, sampling).
  return parsed as unknown as ApiSettings;
}

/** Module-level cache — one read per process. */
let cached: ApiSettings | null | undefined;

export function loadSettings(startDir: string = process.cwd()): ApiSettings | null {
  if (cached !== undefined) return cached;
  const file = findSettingsFile(startDir);
  if (!file) {
    cached = null;
    return null;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    cached = null;
    return null;
  }
  cached = parseSettingsText(text);
  return cached;
}

/** Test-only — reset the cache. Do not call from production code. */
export function _resetSettingsCache() {
  cached = undefined;
}

/**
 * Pick the API entry that matches `name`. If no name is given and there's
 * exactly one API defined, return it. If multiple APIs are defined and no
 * name is given, throw — we can't guess.
 */
/** The runtime view of one `apis[]` entry (CONTRACT.md CONFIG-015). */
function toEntry(api: ApiSettings["apis"][number]): ApiEntry {
  return {
    id: api.id,
    name: api.name,
    requestIdPrefix: api.requestIdPrefix,
    redact: api.redact,
    sampling: api.sampling,
    capture: api.capture,
  };
}

export function resolveApi(
  settings: ApiSettings | null,
  name?: string,
): ApiEntry | null {
  if (!settings || !settings.apis?.length) return null;

  if (name) {
    const match =
      settings.apis.find((a) => a.name === name) ||
      settings.apis.find((a) => a.id === name);
    if (!match) {
      throw new Error(
        `@restlessai/sdk: no API named "${name}" in .restless/settings.json (found: ${settings.apis
          .map((a) => a.name)
          .join(", ")})`,
      );
    }
    return toEntry(match);
  }

  if (settings.apis.length === 1) return toEntry(settings.apis[0]!);

  throw new Error(
    `@restlessai/sdk: .restless/settings.json has multiple APIs (${settings.apis
      .map((a) => a.name)
      .join(
        ", ",
      )}) — pass { api: "<name>" } to restless() to pick one.`,
  );
}
