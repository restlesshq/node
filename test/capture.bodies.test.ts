import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import restless from "../src/index.js";
import { CaptureEngine, type EngineConfig } from "../src/lib/capture.js";
import { _resetSettingsCache } from "../src/lib/settings.js";

type Captured = Parameters<CaptureEngine["record"]>[0];

// Returns the payload a real engine tried to POST for one captured request.
async function upload(captured: Captured, cfg: Partial<EngineConfig> = {}) {
  let sent: any;
  const fetchImpl = vi.fn().mockImplementation(async (_url, init: any) => {
    sent = JSON.parse(init.body);
    return { ok: true, text: async () => "" };
  });
  const engine = new CaptureEngine({
    apiKey: "test",
    baseUrl: "http://localhost:3003",
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...cfg,
  });
  engine.record(captured);
  await new Promise(r => setTimeout(r, 0));
  return sent as any[];
}

function jsonError(): Captured {
  return {
    requestId: "id-1",
    startedAt: new Date().toISOString(),
    routePattern: "/pets/{id}",
    request: {
      method: "POST",
      url: "http://x/pets/42",
      headers: {
        authorization: "Bearer abcdefgh12345678",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "REQ_BODY_MARKER" }),
    },
    response: {
      status: 422,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Pet not found", detail: "RES_BODY_MARKER" }),
    },
    duration: 1,
  };
}

describe("captureBodies: false", () => {
  it("uploads no request or response body for a JSON error", async () => {
    const wire = JSON.stringify(await upload(jsonError(), { captureBodies: false }));
    expect(wire).not.toContain("REQ_BODY_MARKER");
    expect(wire).not.toContain("RES_BODY_MARKER");
  });

  it("uploads no body for a form-encoded request", async () => {
    const captured = jsonError();
    captured.request.headers["content-type"] = "application/x-www-form-urlencoded";
    captured.request.body = "password=REQ_BODY_MARKER";
    const wire = JSON.stringify(await upload(captured, { captureBodies: false }));
    expect(wire).not.toContain("REQ_BODY_MARKER");
  });

  it("does not mark the entry as sampled", async () => {
    const uploads = await upload(jsonError(), { captureBodies: false });
    expect(uploads[0].sampled).toBeUndefined();
  });

  it("still uploads redacted headers and the URL", async () => {
    const wire = JSON.stringify(await upload(jsonError(), { captureBodies: false }));
    expect(wire).toContain("<REDACTED:16:5678>");
    expect(wire).toContain("/pets/42");
  });

  it("keeps the error fingerprint identical to bodies-on", async () => {
    const off = await upload(jsonError(), { captureBodies: false });
    const on = await upload(jsonError());
    expect(on[0].errorFingerprint).toBeDefined();
    expect(off[0].errorFingerprint).toEqual(on[0].errorFingerprint);
  });
});

describe("captureBodies: false does no work on bodies it will not send", () => {
  afterEach(() => vi.restoreAllMocks());

  function jsonSuccess(): Captured {
    const captured = jsonError();
    captured.response.status = 200;
    return captured;
  }

  it("does not parse the bodies of a successful request", async () => {
    const captured = jsonSuccess();
    const parse = vi.spyOn(JSON, "parse");
    await upload(captured, { captureBodies: false });
    expect(parse).not.toHaveBeenCalledWith(captured.request.body);
    expect(parse).not.toHaveBeenCalledWith(captured.response.body);
  });

  it("does parse them with bodies on, so the check above means something", async () => {
    const captured = jsonSuccess();
    const parse = vi.spyOn(JSON, "parse");
    await upload(captured);
    expect(parse).toHaveBeenCalledWith(captured.request.body);
    expect(parse).toHaveBeenCalledWith(captured.response.body);
  });

  it("does not parse the request body of an error", async () => {
    const captured = jsonError();
    const parse = vi.spyOn(JSON, "parse");
    await upload(captured, { captureBodies: false });
    expect(parse).not.toHaveBeenCalledWith(captured.request.body);
  });

  it("does not parse an error's response body when the adapter already fingerprinted it", async () => {
    const captured = jsonError();
    captured.errorFingerprint = {
      key: "422:POST:/pets/{id}:x",
      strategy: "message",
      reason: "set by the adapter",
    };
    const parse = vi.spyOn(JSON, "parse");
    const sent = await upload(captured, { captureBodies: false });
    expect(parse).not.toHaveBeenCalledWith(captured.response.body);
    expect(sent[0].errorFingerprint).toEqual(captured.errorFingerprint);
  });

  it("keeps the fingerprint identical to bodies-on when a redacted key feeds it", async () => {
    const redact = { bodyKeys: ["message"] };
    const off = await upload(jsonError(), { captureBodies: false, redact });
    const on = await upload(jsonError(), { redact });
    expect(on[0].errorFingerprint).toBeDefined();
    expect(off[0].errorFingerprint).toEqual(on[0].errorFingerprint);
  });
});

it("captureBodies defaults to true", async () => {
  const wire = JSON.stringify(await upload(jsonError()));
  expect(wire).toContain("RES_BODY_MARKER");
});

describe("the capture.bodies client option", () => {
  it("reaches the engine, so the upload carries no body", async () => {
    _resetSettingsCache();
    let sent: any;
    const fetchImpl = vi.fn().mockImplementation(async (_url, init: any) => {
      sent = JSON.parse(init.body);
      return { ok: true, text: async () => "" };
    });
    const client = restless("rdme_test", {
      baseUrl: "http://localhost:3003",
      capture: { bodies: false },
      fetch: fetchImpl as unknown as typeof fetch,
    });
    client.engine.record(jsonError());
    await client.flush();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain("RES_BODY_MARKER");
  });
});

describe("capture.bodies from .restless/settings.json", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    _resetSettingsCache();
  });

  function clientIn(settingsJson: string, opts: Record<string, unknown> = {}) {
    dir = mkdtempSync(join(tmpdir(), "restless-capture-"));
    mkdirSync(join(dir, ".restless"));
    writeFileSync(join(dir, ".restless", "settings.json"), settingsJson);
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    _resetSettingsCache();
    const sent: any[] = [];
    const fetchImpl = vi.fn().mockImplementation(async (_url, init: any) => {
      sent.push(...JSON.parse(init.body));
      return { ok: true, text: async () => "" };
    });
    const client = restless("rdme_test", {
      baseUrl: "http://localhost:3003",
      fetch: fetchImpl as unknown as typeof fetch,
      ...opts,
    });
    return { client, sent };
  }

  const SETTINGS_OFF = JSON.stringify({
    version: 1,
    apis: [{ id: "a1", name: "Solo", capture: { bodies: false } }],
  });

  it("turns bodies off with no option in code", async () => {
    const { client, sent } = clientIn(SETTINGS_OFF);
    client.engine.record(jsonError());
    await client.flush();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain("RES_BODY_MARKER");
  });

  it("cannot be overridden by capture.bodies: true in code", async () => {
    const { client, sent } = clientIn(SETTINGS_OFF, { capture: { bodies: true } });
    client.engine.record(jsonError());
    await client.flush();
    expect(JSON.stringify(sent)).not.toContain("RES_BODY_MARKER");
  });

  it("builds the entry as one with no body captured", async () => {
    const { client, sent } = clientIn(SETTINGS_OFF);
    client.engine.record(jsonError());
    await client.flush();
    const entry = sent[0].request.log.entries[0];
    expect(entry.request.postData).toBeUndefined();
    expect(entry.response.content.text).toBe("");
  });
});

it("a sampled stub with bodies off is still a bodyless stub", async () => {
  const uploads = await upload({ ...jsonError(), sampled: true }, { captureBodies: false });
  expect(uploads[0].sampled).toBe(true);
  expect(JSON.stringify(uploads)).not.toContain("RES_BODY_MARKER");
});
