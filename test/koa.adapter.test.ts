import { describe, it, expect, vi, beforeEach } from "vitest";
import restlessKoa from "../src/adapters/koa.js";
import { _resetSettingsCache } from "../src/lib/settings.js";

/**
 * Build a minimal mock Koa ctx. Enough surface for the SDK middleware to
 * read headers/body and stamp response state without pulling Koa in as a
 * test dep.
 */
function mockCtx(overrides: any = {}) {
  const resHeaders: Record<string, string> = {};
  return {
    protocol: "http",
    host: "localhost",
    originalUrl: "/upload",
    url: "/upload",
    method: "POST",
    status: 200,
    body: "ok",
    request: {
      headers: {
        host: "localhost",
        "content-type": "multipart/form-data; boundary=----x",
      },
      body: undefined,
    },
    response: { headers: resHeaders },
    set: (k: string, v: string) => {
      resHeaders[k] = v;
    },
    ...overrides,
  };
}

describe("koa adapter", () => {
  beforeEach(() => _resetSettingsCache());

  it("captures a circular multipart body without throwing (records body undefined)", async () => {
    // Regression: a multipart parser that attaches parsed fields to
    // ctx.request.body can produce circular structures (a file's `.fields`
    // back-pointer). Pre-fix, `JSON.stringify(ctx.request.body)` threw and
    // broke the request path.
    let uploaded: any;
    const fetchImpl = vi.fn(async (_url: string, init: any) => {
      uploaded = JSON.parse(init.body);
      return { ok: true, text: async () => "" } as any;
    });
    const client = restlessKoa("rdme_test", {
      baseUrl: "http://localhost:3003",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const mw = client.setup(() => ({ apiKey: "k" }));

    // body.schema.fields === body.
    const file: any = { type: "file", filename: "a.png" };
    const fields: any = { schema: file };
    file.fields = fields;

    const ctx = mockCtx();
    ctx.request.body = fields;

    // The request completes normally: middleware resolves, no throw.
    await expect(mw(ctx, async () => {})).resolves.toBeUndefined();

    await client.flush();
    expect(fetchImpl).toHaveBeenCalled();
    const entry = uploaded[0].request.log.entries[0];
    // No postData recorded because the body dropped to undefined.
    expect(entry.request.postData).toBeUndefined();
  });

  it("still captures a normal JSON body", async () => {
    let uploaded: any;
    const fetchImpl = vi.fn(async (_url: string, init: any) => {
      uploaded = JSON.parse(init.body);
      return { ok: true, text: async () => "" } as any;
    });
    const client = restlessKoa("rdme_test", {
      baseUrl: "http://localhost:3003",
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const mw = client.setup(() => ({ apiKey: "k" }));

    const ctx = mockCtx({
      request: {
        headers: { host: "localhost", "content-type": "application/json" },
        body: { hello: "world" },
      },
    });

    await mw(ctx, async () => {});
    await client.flush();

    const entry = uploaded[0].request.log.entries[0];
    expect(entry.request.postData.text).toBe('{"hello":"world"}');
  });
});

describe("koa adapter: debug object on a +json error", () => {
  beforeEach(() => _resetSettingsCache());

  /**
   * A ctx whose `body` setter does what Koa's does when given an object:
   * it sets the content-type to JSON, whatever was there before.
   */
  function koaLikeCtx(contentType: string, body: unknown) {
    const ctx = mockCtx({ method: "GET", originalUrl: "/missing", url: "/missing", status: 404 });
    let current: unknown = body;
    Object.defineProperty(ctx, "body", {
      get: () => current,
      set: (value: unknown) => {
        current = value;
        if (value !== null && typeof value === "object") {
          ctx.response.headers["content-type"] = "application/json; charset=utf-8";
        }
      },
    });
    ctx.response.headers["content-type"] = contentType;
    return ctx;
  }

  it("keeps the response content-type when it merges the debug object", async () => {
    const fetchImpl = (async () => ({
      ok: true,
      json: async () => ({ ingested: 1, docsUrl: "https://acme.restlessdocs.com" }),
      text: async () => "",
    })) as unknown as typeof fetch;
    const client = restlessKoa("rdme_test", { baseUrl: "http://localhost:3003", fetch: fetchImpl });
    const mw = client.setup(() => ({}));

    // The portal origin is learned from an upload response.
    await mw(mockCtx({ method: "GET", originalUrl: "/warm", url: "/warm" }), async () => {});
    await client.flush();

    const ctx = koaLikeCtx("application/problem+json; charset=utf-8", {
      type: "about:blank",
      title: "Not Found",
      status: 404,
    });
    await mw(ctx, async () => {});

    expect((ctx.body as any).debug.cli).toMatch(/npx restless debug/);
    expect((ctx.body as any).title).toBe("Not Found");
    expect(ctx.response.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
  });

  it.each([
    ["a Buffer", () => Buffer.from('{"title":"Not Found","status":404}')],
    ["a stream", () => ({ pipe: () => {}, on: () => {} })],
  ])("leaves %s body exactly as the handler set it", async (_label, makeBody) => {
    const fetchImpl = (async () => ({
      ok: true,
      json: async () => ({ ingested: 1, docsUrl: "https://acme.restlessdocs.com" }),
      text: async () => "",
    })) as unknown as typeof fetch;
    const client = restlessKoa("rdme_test", { baseUrl: "http://localhost:3003", fetch: fetchImpl });
    const mw = client.setup(() => ({}));
    await mw(mockCtx({ method: "GET", originalUrl: "/warm", url: "/warm" }), async () => {});
    await client.flush();

    const body = makeBody();
    const ctx = koaLikeCtx("application/problem+json", body);
    await mw(ctx, async () => {});

    expect(ctx.body).toBe(body);
    expect(ctx.response.headers["content-type"]).toBe("application/problem+json");
  });
});

describe("koa adapter: logged URL scheme (RES-21)", () => {
  beforeEach(() => _resetSettingsCache());

  async function loggedUrl(ctxOverrides: any): Promise<string> {
    let uploaded: any;
    const fetchImpl = vi.fn(async (_url: string, init: any) => {
      uploaded = JSON.parse(init.body);
      return { ok: true, text: async () => "" } as any;
    });
    const client = restlessKoa("rdme_test", { baseUrl: "http://localhost:3003", fetch: fetchImpl as unknown as typeof fetch });
    const mw = client.setup(() => ({}));
    await mw(mockCtx({ method: "GET", originalUrl: "/v1/ping", url: "/v1/ping", ...ctxOverrides }), async () => {});
    await client.flush();
    return uploaded[0].request.log.entries[0].request.url;
  }

  it("logs https from x-forwarded-proto even without app.proxy", async () => {
    // Without `app.proxy = true`, Koa's own ctx.protocol ignores the header.
    const url = await loggedUrl({
      protocol: "http",
      request: { headers: { host: "localhost", "x-forwarded-proto": "https" }, body: undefined },
    });
    expect(url).toBe("https://localhost/v1/ping");
  });

  it("keeps https when ctx.protocol reports a TLS socket", async () => {
    expect(await loggedUrl({ protocol: "https" })).toBe("https://localhost/v1/ping");
  });

  it("logs http for a plain request", async () => {
    expect(await loggedUrl({})).toBe("http://localhost/v1/ping");
  });
});
