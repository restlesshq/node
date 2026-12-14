import type {
  ClientOptions,
  SetupCallback,
  SetupResult,
  CapturedRequest,
  UserContext,
  HarEntry,
  OwnerDetails,
  OwnerSetup,
  ProjectDetails,
  ProjectSetup,
  SamplingMode,
  SamplingConfig,
} from "./types.js";
import { CaptureEngine } from "./lib/capture.js";
import { mask } from "./lib/mask.js";
import {
  newRequestId,
  formatRequestId,
  stripRequestIdPrefix,
} from "./lib/requestId.js";
import { loadSettings, resolveApi } from "./lib/settings.js";
import { ensureEnvLoaded } from "./lib/env.js";
import { resolveBaseUrl, isTestRun, debugEnabled } from "./lib/uploader.js";
import { normalizeSampling } from "./lib/sampling.js";
import { resolveCaptureBodies } from "./lib/captureConfig.js";
import { universalMiddleware } from "./lib/universal.js";
import { SPEC_VERSION, CONFORMANCE_LEVEL } from "./lib/version.js";
import { errorHandler } from "./adapters/_shared.js";

export type {
  ClientOptions,
  SetupCallback,
  SetupResult,
  CapturedRequest,
  UserContext,
  HarEntry,
  OwnerDetails,
  OwnerSetup,
  ProjectDetails,
  ProjectSetup,
  SamplingMode,
  SamplingConfig,
};

/** Client returned by `restless(apiKey, opts?)`. */
export interface RestlessClient {
  /**
   * Register a per-request callback and get back a polymorphic middleware
   * that auto-detects the framework it's called from (Express, Koa, Hono,
   * Fastify, Next.js, or bare Node http). No framework-specific import
   * needed for the common frameworks.
   */
  setup(cb: SetupCallback): ReturnType<typeof universalMiddleware>;

  /**
   * Hash an end-user API key into the shared `sha512-<base64>?<last4>` format.
   * Returns `undefined` for falsy input. Pass the raw header through; don't
   * substitute a string like `'anonymous'` (the last 4 chars would leak).
   */
  mask(apiKey: string | undefined | null): string | undefined;

  /** Force-upload the queued batch. */
  flush(): Promise<void>;

  /**
   * Express-only. Register after your routes (`app.use(restless.errorHandler)`)
   * so a handler that throws is fingerprinted by its throw site rather than
   * by the text of your error page. Passes the error straight on; Express's
   * own error handling is unaffected. See README.
   */
  errorHandler: typeof errorHandler;

  /** @internal: adapters only. */
  engine: CaptureEngine;
}

/**
 * Construct a restless client.
 *
 *     const restless = require('@restlessai/sdk')(process.env.RESTLESS_KEY);
 *     app.use(restless.setup((req) => ({
 *       apiKey: restless.mask(req.headers.authorization),
 *       owner: {
 *         id: req.user.workspaceId,
 *         // enrich is the only channel for owner metadata; runs once per id.
 *         enrich: async (id) => ({ label: (await db.workspaces.findById(id)).name }),
 *       },
 *     })));
 */
function restless(apiKey?: string, opts: ClientOptions = {}): RestlessClient {
  // Explicit key wins. Only fall back to the .env walk if nothing was passed
  // and process.env doesn't already have it; otherwise we'd touch the
  // filesystem (and pull unrelated vars into process.env) unnecessarily.
  let resolvedKey =
    apiKey || process.env.RESTLESS_KEY || process.env.README_API_KEY;
  if (!resolvedKey) {
    ensureEnvLoaded();
    resolvedKey =
      process.env.RESTLESS_KEY || process.env.README_API_KEY || "";
  }

  if (!resolvedKey && !isTestRun()) {
    console.warn(
      "[@restlessai/sdk] no API key found — set RESTLESS_KEY in your environment or pass it to restless(). Captured requests will not be uploaded.",
    );
  }

  // Read .restless/settings.json for per-API config: the requestIdPrefix and the
  // redact lists. We no longer auto-populate an owner on the SetupResult:
  // owner.id is now a customer/tenant concept the user supplies per-request.
  let requestIdPrefix: string | undefined;
  let settingsRedact: ClientOptions["redact"] | undefined;
  let settingsSampling: unknown;
  let settingsCapture: unknown;
  try {
    const settings = loadSettings();
    const api = resolveApi(settings, opts.api);
    if (api) {
      requestIdPrefix = api.requestIdPrefix;
      settingsRedact = api.redact;
      settingsSampling = api.sampling;
      settingsCapture = api.capture;
    }
  } catch (err) {
    throw err;
  }

  // Settings-sourced redaction + user-sourced redaction are BOTH additive on
  // top of the built-in defaults.
  const mergedRedact: ClientOptions["redact"] = {
    headers: [
      ...(settingsRedact?.headers || []),
      ...(opts.redact?.headers || []),
    ],
    bodyKeys: [
      ...(settingsRedact?.bodyKeys || []),
      ...(opts.redact?.bodyKeys || []),
    ],
    queryParams: [
      ...(settingsRedact?.queryParams || []),
      ...(opts.redact?.queryParams || []),
    ],
  };

  // Code wins over the settings file, per route (CONTRACT.md SAMPLE-014). A
  // bad value never throws: it falls back to "on" and says so under DEBUG.
  const sampling = normalizeSampling(settingsSampling, opts.sampling);
  if (debugEnabled()) {
    for (const w of sampling.warnings) console.warn(`[@restlessai/sdk] ${w}`);
  }

  const capture = resolveCaptureBodies(settingsCapture, opts.capture);
  if (debugEnabled()) {
    for (const w of capture.warnings) console.warn(`[@restlessai/sdk] ${w}`);
  }

  const engine = new CaptureEngine({
    apiKey: resolvedKey,
    // Explicit option wins over RESTLESS_BASE_URL, which wins over the
    // default. Same precedence as `base_url=` in the Python SDK and
    // `WithBaseURL(...)` in Go.
    baseUrl: resolveBaseUrl(opts.baseUrl),
    requestIdPrefix,
    fetchImpl: opts.fetch,
    redact: mergedRedact,
    sampling: sampling.config,
    captureBodies: capture.bodies,
  });

  const client: RestlessClient = {
    engine,
    mask,
    errorHandler,
    flush: () => engine.flush(),
    setup(cb) {
      engine.setCallback(cb);
      const handle = { __restless: client, __cb: cb };
      const mw = universalMiddleware(handle) as ReturnType<
        typeof universalMiddleware
      > & { __restless: RestlessClient; __cb: SetupCallback };
      // The per-framework subpath factories (@restlessai/sdk/express, etc.)
      // expect `setup(cb)` to return a SetupHandle. Attach the handle props
      // directly on the function so both patterns work:
      //   app.use(restless.setup(cb))                    ← universal middleware
      //   require('@restlessai/sdk/express')(k).setup(cb) ← still opts into the
      //   explicit adapter via the handle props.
      mw.__restless = client;
      mw.__cb = cb;
      return mw;
    },
  };

  return client;
}


export default Object.assign(restless, {
  mask,
  newRequestId,
  formatRequestId,
  stripRequestIdPrefix,
  errorHandler,
  SPEC_VERSION,
  CONFORMANCE_LEVEL,
  CaptureEngine,
});
