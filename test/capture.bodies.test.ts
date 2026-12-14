import { describe, it, expect, vi } from "vitest";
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
