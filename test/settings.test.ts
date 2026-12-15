import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadSettings,
  parseSettingsText,
  stripTrailingCommas,
  resolveApi,
  _resetSettingsCache,
} from "../src/lib/settings.js";

function makeSettingsDir(contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "restless-settings-"));
  const api = join(dir, ".restless");
  mkdirSync(api);
  writeFileSync(join(api, "settings.json"), JSON.stringify(contents));
  return dir;
}

describe("settings loader", () => {
  beforeEach(() => _resetSettingsCache());

  it("walks up to find .restless/settings.json", () => {
    const dir = makeSettingsDir({
      version: 1,
      apis: [{ id: "abc", name: "Test" }],
    });
    try {
      const nested = join(dir, "a", "b", "c");
      mkdirSync(nested, { recursive: true });
      const s = loadSettings(nested);
      expect(s?.apis[0]?.name).toBe("Test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a hand-edited file with trailing commas", () => {
    const dir = mkdtempSync(join(tmpdir(), "restless-settings-"));
    mkdirSync(join(dir, ".restless"));
    writeFileSync(
      join(dir, ".restless", "settings.json"),
      `{
        "version": 1,
        "apis": [
          { "id": "abc", "name": "Test", "redact": { "headers": ["x-company-auth",] }, },
        ],
      }`,
    );
    try {
      const s = loadSettings(dir);
      expect(s?.apis[0]?.redact?.headers).toEqual(["x-company-auth"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when no file exists", () => {
    const s = loadSettings("/tmp/definitely-does-not-exist-asdf1234");
    expect(s).toBeNull();
  });
});

describe("resolveApi", () => {
  it("picks the one API when only one exists", () => {
    const picked = resolveApi({
      version: 1,
      apis: [{ id: "a1", name: "Solo", requestIdPrefix: "SOL" }],
    });
    expect(picked).toEqual({ id: "a1", name: "Solo", requestIdPrefix: "SOL" });
  });

  it("carries the capture block through for a single API", () => {
    const picked = resolveApi({
      version: 1,
      apis: [{ id: "a1", name: "Solo", capture: { bodies: false } }],
    });
    expect(picked?.capture).toEqual({ bodies: false });
  });

  it("carries the capture block through for a named API", () => {
    const picked = resolveApi(
      {
        version: 1,
        apis: [
          { id: "a1", name: "Public", capture: { bodies: false } },
          { id: "a2", name: "Internal" },
        ],
      },
      "Public",
    );
    expect(picked?.capture).toEqual({ bodies: false });
  });

  it("picks by name when multiple exist", () => {
    const picked = resolveApi(
      {
        version: 1,
        apis: [
          { id: "a1", name: "Public" },
          { id: "a2", name: "Internal" },
        ],
      },
      "Internal",
    );
    expect(picked?.id).toBe("a2");
  });

  it("also matches by id", () => {
    const picked = resolveApi(
      {
        version: 1,
        apis: [{ id: "abc", name: "Test" }],
      },
      "abc",
    );
    expect(picked?.name).toBe("Test");
  });

  it("throws on ambiguous multi-API settings without a name", () => {
    expect(() =>
      resolveApi({
        version: 1,
        apis: [
          { id: "a1", name: "Public" },
          { id: "a2", name: "Internal" },
        ],
      }),
    ).toThrow(/multiple APIs/);
  });

  it("throws on missing name match", () => {
    expect(() =>
      resolveApi(
        {
          version: 1,
          apis: [{ id: "a1", name: "Public" }],
        },
        "Unknown",
      ),
    ).toThrow(/no API named "Unknown"/);
  });

  it("returns null for empty settings", () => {
    expect(resolveApi(null)).toBeNull();
    expect(resolveApi({ version: 1, apis: [] })).toBeNull();
  });
});

describe("parseSettingsText", () => {
  const VALUE = { version: 1, apis: [{ id: "a", name: "A" }] };

  it("parses strict JSON to the same value JSON.parse gives", () => {
    const text = JSON.stringify(VALUE);
    expect(parseSettingsText(text)).toEqual(JSON.parse(text));
  });

  it.each([
    ["a trailing comma in an object", '{"version":1,"apis":[{"id":"a","name":"A"}],}'],
    ["a trailing comma in an array", '{"version":1,"apis":[{"id":"a","name":"A"},]}'],
    ["whitespace and newlines around the comma", '{"version":1,"apis":[{"id":"a","name":"A"} ,\r\n\t] ,\n}'],
    ["trailing commas at every depth", '{"version":1,"apis":[{"id":"a","name":"A",},],}'],
  ])("accepts %s", (_label, text) => {
    expect(parseSettingsText(text)).toEqual(VALUE);
  });

  it("leaves a comma before a brace alone inside a string", () => {
    const parsed = parseSettingsText('{"version":1,"apis":[{"id":"a","name":"A,} ,] x"}]}');
    expect(parsed?.apis[0]?.name).toBe("A,} ,] x");
  });

  it("does not end a string at an escaped quote", () => {
    const parsed = parseSettingsText('{"version":1,"apis":[{"id":"a","name":"say \\"hi\\",}"}]}');
    expect(parsed?.apis[0]?.name).toBe('say "hi",}');
  });

  it.each([
    ["an unclosed object", '{"version":1'],
    ["an empty file", ""],
    ["two trailing commas", '{"version":1,"apis":[],,}'],
    ["a leading comma", '{,"version":1,"apis":[]}'],
    ["a lone comma in an array", '{"version":1,"apis":[,]}'],
    ["a lone comma in an object", "{,}"],
    ["a comma after a colon", '{"version":,}'],
    ["a line comment", '{"version":1, // note\n"apis":[]}'],
    ["a block comment", '{"version":1,/* note */"apis":[]}'],
    ["single-quoted strings", "{'version':1,'apis':[]}"],
    ["a top-level array", "[]"],
    ["a top-level null", "null"],
    ["apis that is not an array", '{"version":1,"apis":"x"}'],
    ["an apis entry that is not an object", '{"version":1,"apis":[null]}'],
  ])("returns null for %s", (_label, text) => {
    expect(parseSettingsText(text)).toBeNull();
  });

  it("leaves valid JSON byte for byte unchanged", () => {
    const text = JSON.stringify(
      { a: [1, [2, { b: ",}" }], "x\\", 'q"uote,]'], c: { d: null, e: [true, false] }, "k,}": ", ]" },
      null,
      2,
    );
    expect(stripTrailingCommas(text)).toBe(text);
  });

  it("accepts a file with no apis key", () => {
    expect(parseSettingsText('{"version":1,}')).toEqual({ version: 1 });
  });
});
