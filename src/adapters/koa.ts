import type { ClientOptions } from "../types.js";
import {
  isSetupHandle,
  newRequestId,
  requestIdResponseHeaders,
  buildDebugInjection,
  applyInternalBodyMods,
  lookupErrorRecovery,
  resolveBlock,
  recordThrown,
  errorStatus,
  requestScheme,
  type SetupHandle,
} from "./_shared.js";
import {
  makeAdapterClient,
  type AdapterClient,
} from "../lib/adapterFactory.js";
import { safeStringifyReqBody } from "../lib/har.js";

function koaMiddleware(handle: SetupHandle) {
  if (!isSetupHandle(handle)) {
    throw new Error(
      "@restlessai/sdk/koa: expected restless.setup(cb). See README.",
    );
  }
  const engine = handle.__restless.engine;
  const opts = engine.uploader.getOptions();

  return async (ctx: any, next: () => Promise<void>) => {
    const reqHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.request.headers)) {
      if (v) reqHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }
    // `ctx.protocol` is "https" for a TLS socket, or (with `app.proxy`) the
    // forwarded proto, so it stands in for the socket check HAR-013 falls
    // back to.
    const protocol = requestScheme(ctx.request.headers, ctx.protocol === "https");
    const fullUrl = `${protocol}://${ctx.host}${ctx.originalUrl || ctx.url}`;

    // Pass the native Koa ctx through — users can access ctx.state,
    // ctx.request.body, etc.
    const setup = await engine.resolve(ctx);

    const blocked = resolveBlock(setup);
    if (blocked) {
      ctx.status = blocked.status;
      ctx.body = { error: blocked.message };
      return;
    }

    const rawId = newRequestId();
    const idHeaders = requestIdResponseHeaders(
      rawId,
      reqHeaders,
      opts.requestIdPrefix,
      opts.hasApiKey,
    );
    for (const [k, v] of Object.entries(idHeaders)) ctx.set(k, v);

    const startedAt = new Date().toISOString();
    const startTime = Date.now();

    let failure: { err: unknown } | undefined;
    try {
      await next();
    } catch (err) {
      failure = { err };
    }

    const duration = Date.now() - startTime;
    // @koa/router sets this to the path the route was registered with,
    // which can be a RegExp: that has no template to report.
    const matched = (ctx as any)._matchedRoute as unknown;
    const routePattern = typeof matched === "string" ? matched : undefined;

    // One decision per request (SAMPLE-032). Koa has not written anything
    // yet, either way: it responds after the middleware stack unwinds.
    const outcome = engine.sample(
      ctx.method,
      routePattern,
      failure ? errorStatus(failure.err) : ctx.status,
    );

    // Dropped: no log, so no id header pointing at one (SAMPLE-033). On a
    // throw too: an upstream try/catch can respond without Koa's onerror.
    if (outcome === "drop") {
      for (const k of Object.keys(idHeaders)) ctx.remove(k);
      if (failure) throw failure.err;
      return;
    }

    if (failure) {
      // Koa unwinds a downstream throw through every awaiting middleware
      // before ctx.onerror builds the response, so this is the only point
      // at which the SDK can see the exception at all. There is no body yet
      // to fingerprint or inject into; what we want is the log, with the
      // stack, so the crash groups by throw site.
      recordThrown(engine, failure.err, {
        requestId: rawId,
        startedAt,
        duration,
        routePattern,
        request: {
          method: ctx.method,
          url: fullUrl,
          headers: reqHeaders,
          body: engine.capturesBodies
            ? safeStringifyReqBody(
                ctx.request.body,
                reqHeaders["content-type"],
              )
            : undefined,
        },
        user: { apiKey: setup.apiKey, project: setup.project },
      });
      // Untouched, so Koa's own error handling behaves exactly as it would
      // without the SDK installed (SAFETY-001).
      throw failure.err;
    }

    const preResHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.response.headers)) {
      if (v) preResHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }

    let rawBody: string | undefined;
    if (typeof ctx.body === "string") rawBody = ctx.body;
    else if (isJsonValueBody(ctx.body)) {
      try {
        rawBody = JSON.stringify(ctx.body);
      } catch {
        rawBody = undefined;
      }
    }

    const { fingerprint, recovery } = lookupErrorRecovery(engine, {
      request: { method: ctx.method, url: fullUrl, headers: reqHeaders },
      response: {
        status: ctx.status,
        headers: preResHeaders,
        body: rawBody,
      },
      routePattern,
    });

    const debug = buildDebugInjection({
      status: ctx.status,
      requestId: rawId,
      prefix: opts.requestIdPrefix,
      recovery,
      fingerprint: fingerprint?.key,
      strategy: fingerprint?.strategy,
      method: ctx.method,
      path: routePattern,
      portalUrl: engine.portalUrl,
    });
    for (const [k, v] of Object.entries(debug.headers)) ctx.set(k, v);

    const resHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.response.headers)) {
      if (v) resHeaders[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }

    const modified = applyInternalBodyMods(
      rawBody,
      resHeaders["content-type"] || "application/json",
      debug.mutateJsonBody,
    );

    if (modified && modified !== rawBody) {
      ctx.body = JSON.parse(modified);
      // Koa's body setter retypes an object body as application/json. Put
      // back what the app declared, e.g. application/problem+json.
      const declared = resHeaders["content-type"];
      if (declared) ctx.set("content-type", declared);
    }

    engine.record({
      requestId: rawId,
      startedAt,
      routePattern,
      request: {
        method: ctx.method,
        url: fullUrl,
        headers: reqHeaders,
        body: engine.capturesBodies
          ? safeStringifyReqBody(ctx.request.body, reqHeaders["content-type"])
          : undefined,
      },
      response: {
        status: ctx.status,
        headers: resHeaders,
        body: modified,
      },
      duration,
      user: {
        apiKey: setup.apiKey,
        project: setup.project,
      },
      errorFingerprint: fingerprint,
      sampled: outcome === "stub",
    });
  };
}

/** Object bodies Koa sends as bytes or a stream, not as JSON. */
const NON_JSON_BODY_TYPES = [Buffer, Blob, ReadableStream, Response];

/**
 * An object body Koa will serialize as JSON. Stringifying any other object
 * body produces something that is not the response, so those are left to
 * Koa untouched and uncaptured.
 */
function isJsonValueBody(body: unknown): body is object {
  if (body === null || typeof body !== "object") return false;
  if (NON_JSON_BODY_TYPES.some((type) => body instanceof type)) return false;
  // A Node stream.
  return typeof (body as { pipe?: unknown }).pipe !== "function";
}

type KoaMiddleware = ReturnType<typeof koaMiddleware>;

function restlessKoa(
  apiKey?: string,
  opts: ClientOptions = {},
): AdapterClient<KoaMiddleware> {
  return makeAdapterClient(apiKey, opts, (handle) => koaMiddleware(handle));
}

export default Object.assign(restlessKoa, { middleware: koaMiddleware });
