import type {
  CapturedRequest,
  OwnerDetails,
  SetupCallback,
  SetupResult,
} from "../types.js";
import { Uploader, type UploaderConfig } from "./uploader.js";
import { Blocklist } from "./blocklist.js";
import { EnrichCache } from "./enrichCache.js";
import { RecoveryCache } from "./recoveryCache.js";
import {
  redactHeaders,
  redactUrl,
  redactBody,
  truncateBody,
  type RedactOptions,
} from "./redact.js";
import { fingerprint, type Fingerprint } from "./fingerprint.js";
import {
  decide,
  resolveMode,
  samplingHash,
  type NormalizedSampling,
  type SamplingOutcome,
} from "./sampling.js";

export const MAX_BODY_BYTES = 256 * 1024;

export interface EngineConfig
  extends Omit<UploaderConfig, "onResponse" | "samplingHash"> {
  redact?: RedactOptions;
  /** Merged and validated by `normalizeSampling`. Absent means all "on". */
  sampling?: NormalizedSampling;
  /** `false` uploads no request or response body (CAPTURE-003). Default `true`. */
  captureBodies?: boolean;
}

/**
 * Shape `engine.resolve()` returns: the setup result with owner merged + enriched.
 *
 * Note the wire-format field is still `project` (server-coupled). The user
 * supplies `owner` in their callback; `resolve()` normalizes either `owner`
 * or the legacy `project` alias to this internal shape.
 */
export interface ResolvedSetup {
  apiKey?: string;
  project?: OwnerDetails & { id?: string };
  block?: SetupResult["block"];
  [key: string]: unknown;
}

export class CaptureEngine {
  readonly uploader: Uploader;
  readonly blocklist: Blocklist;
  readonly enrichCache: EnrichCache;
  readonly recoveryCache: RecoveryCache;
  private callback: SetupCallback | null = null;
  private redactOpts: RedactOptions;
  private readonly captureBodies: boolean;
  // The project's public portal origin (scheme + host, no trailing slash),
  // learned from the server's `/v1/request` response. Never derived here.

  // Undefined until the first batch round-trips, and the injection then emits
  // no URL at all: there is no fallback, by design. One cold-start window.
  private cachedPortalUrl: string | undefined;

  // Only set for a non-default config (SAMPLE-041). Without one, `sample()`
  // is a constant "full" and nothing about sampling touches the wire.
  private readonly sampling: NormalizedSampling | undefined;
  private readonly samplingHash: string | undefined;
  private samplingReport: "unsent" | "inflight" | "sent" = "unsent";

  constructor(cfg: EngineConfig) {
    this.blocklist = new Blocklist();
    this.enrichCache = new EnrichCache();
    this.recoveryCache = new RecoveryCache();
    this.redactOpts = cfg.redact || {};
    this.captureBodies = cfg.captureBodies !== false;
    const hash = cfg.sampling ? samplingHash(cfg.sampling) : null;
    if (cfg.sampling && hash) {
      this.sampling = cfg.sampling;
      this.samplingHash = hash;
    }
    this.uploader = new Uploader({
      ...cfg,
      samplingHash: this.samplingHash,
      onResponse: (body, batchFingerprints) =>
        this.handleServerResponse(body, batchFingerprints),
    });
  }

  /**
   * The sampling outcome for one request (CONTRACT.md SAMPLE-030). Adapters
   * call this exactly once, when the status is final and before any SDK
   * header goes out (SAMPLE-032), and act on the answer: `drop` means no
   * id header, no injection and no `record()`; `stub` means record with
   * `sampled: true`.
   *
   * Never throws. Anything unexpected sends the request in full
   * (SAMPLE-035): sampling may only ever remove data, never break capture.
   */
  sample(
    method: string,
    routePattern: string | undefined,
    status: number,
  ): SamplingOutcome {
    if (!this.sampling) return "full";
    try {
      this.reportSampling(false);
      const mode = resolveMode(this.sampling, method, routePattern);
      return decide(mode, status, Math.random());
    } catch {
      return "full";
    }
  }

  /**
   * Tell the ingest which config produced this process's uploads, so an
   * "off" endpoint does not read as a dead one (SAMPLE-050..053). Once per
   * process on the first decision; again only when the server asks.
   */
  private reportSampling(resend: boolean): void {
    if (!this.sampling || !this.samplingHash) return;
    if (this.samplingReport === "inflight") return;
    if (this.samplingReport === "sent" && !resend) return;
    this.samplingReport = "inflight";
    const routes: Record<string, unknown> = {};
    for (const key of [...this.sampling.routes.keys()].sort()) {
      routes[key] = this.sampling.routes.get(key);
    }
    // 'sent' on failure too, deliberately (SAMPLE-051): a lost report is
    // recovered when an upload response asks via needsSamplingConfig.
    const done = () => {
      this.samplingReport = "sent";
    };
    void this.uploader
      .sendSamplingReport({
        hash: this.samplingHash,
        default: this.sampling.default,
        routes,
        creator: { name: "@restlessai/sdk", version: __SDK_VERSION__ },
      })
      .then(done, done);
  }

  setCallback(cb: SetupCallback) {
    this.callback = cb;
  }

  /** False under `capture: { bodies: false }`. Adapters use it to skip building a body nobody will read. */
  get capturesBodies(): boolean {
    return this.captureBodies;
  }

  /** Server-published portal origin, or `undefined` before the first upload. */
  get portalUrl(): string | undefined {
    return this.cachedPortalUrl;
  }

  /**
   * Server-driven cache management piggybacked on the `/v1/request` upload
   * response. Two channels:
   *
   *   - `needsEnrichment: [ownerId...]` — invalidate per-owner enrich cache.
   *   - `recoveryMessages: { [fingerprintKey]: string }` — Agent Recovery
   *     "next steps" messages. We populate the positive cache from the
   *     dict, then negative-cache every fingerprint we just uploaded that
   *     the server didn't return a message for. This guarantees the
   *     SECOND occurrence of every error is a sync cache hit (positive or
   *     negative), so the hot path never waits on the network.
   */
  private handleServerResponse(
    body: unknown,
    batchFingerprints: string[] = [],
  ): void {
    if (!body || typeof body !== "object") return;
    const obj = body as {
      needsEnrichment?: unknown;
      recoveryMessages?: unknown;
      docsUrl?: unknown;
      needsSamplingConfig?: unknown;
    };

    if (obj.needsSamplingConfig === true) this.reportSampling(true);

    if (Array.isArray(obj.needsEnrichment)) {
      for (const key of obj.needsEnrichment) {
        if (typeof key === "string") this.enrichCache.invalidate(key);
      }
    }

    // The wire key stays `docsUrl`: every already-deployed SDK reads it, and
    // renaming it would strand them all with no portal origin at all.

    // Origin only. Trailing slash stripped defensively so the server can be
    // lax about what it sends and we never build a `//logs/<id>`.
    if (typeof obj.docsUrl === "string" && obj.docsUrl) {
      this.cachedPortalUrl = obj.docsUrl.replace(/\/+$/, "");
    }

    const messages =
      obj.recoveryMessages && typeof obj.recoveryMessages === "object"
        ? (obj.recoveryMessages as Record<string, unknown>)
        : {};
    for (const key of batchFingerprints) {
      const v = messages[key];
      if (typeof v === "string") {
        this.recoveryCache.set(key, v);
      } else if (v === null) {
        this.recoveryCache.set(key, null);
      } else if (this.recoveryCache.get(key) === undefined) {
        // Only write a fresh negative entry; don't clobber a positive
        // cached value the server already gave us on a previous round.
        this.recoveryCache.set(key, null);
      }
    }
  }

  /**
   * Sync lookup for an injected Agent Recovery message. Hot-path safe:
   * returns from the local cache, never touches the network. A cold miss
   * just returns `undefined` and the adapter injects no message — the
   * next upload pulls the message back and the next occurrence hits.
   */
  lookupRecovery(fingerprintKey: string): string | undefined {
    const v = this.recoveryCache.get(fingerprintKey);
    return typeof v === "string" ? v : undefined;
  }



  /**
   * Compute (or no-op for non-errors) the error fingerprint for a captured
   * request. Adapters call this BEFORE building the debug-injection so
   * they can look up a recovery message; the result is then attached to
   * the CapturedRequest so `record()` doesn't recompute it.
   */
  computeFingerprint(captured: CapturedRequest): Fingerprint | undefined {
    if (captured.response.status < 400) return undefined;
    let parsed: unknown = captured.response.body;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        // leave as string; fingerprint() handles both shapes
      }
    }
    return fingerprint({
      status: captured.response.status,
      method: captured.request.method,
      route: captured.routePattern,
      responseHeaders: captured.response.headers,
      responseBody: parsed,
      // Present only when an adapter caught the exception behind this
      // response. It outranks the message strategy, so an identical
      // crashing handler groups by throw site rather than by whatever
      // prose the framework's error page happened to render.
      stackTrace: captured.stackTrace,
    });
  }

  async resolve(req: unknown): Promise<ResolvedSetup> {
    if (!this.callback) return {};

    let result: SetupResult;
    try {
      result = (await this.callback(req)) || {};
    } catch {
      return {};
    }

    // Accept either `owner` (preferred) or `project` (legacy alias).
    // `owner` wins when both are supplied so a caller mid-migration can
    // safely add the new field without ripping out the old one yet.
    const { owner: rawOwner, project: rawProject, ...rest } = result;
    const raw = rawOwner || rawProject;
    if (!raw) {
      // No owner → just apiKey + anything else.
      return rest as ResolvedSetup;
    }

    // Owner metadata flows exclusively through `enrich` now — the only
    // field we carry off the raw owner is `id`. Any other inline keys the
    // caller put on `owner` are intentionally dropped (they used to be
    // supported; `enrich` is the single channel now).
    const { enrich, id } = raw;
    const baseOwner: OwnerDetails & { id?: string } =
      id !== undefined ? { id } : {};
    const cacheKey = id || rest.apiKey;

    // A blocked request never reaches the handler, and no adapter logs one
    // except Fastify (whose onSend still fires). Enriching it is pure
    // waste: without this, a banned tenant costs one database lookup per
    // owner id, every time the cache expires, forever. Ship the id alone -
    // it is still the dashboard's grouping key.
    if (result.block) {
      return { ...rest, project: baseOwner } as ResolvedSetup;
    }

    // We cache the enriched VALUE (not just a freshness marker) so
    // every upload carries owner metadata, even when we skip running
    // the (potentially expensive) enrich callback. Without this every
    // request after the first would land in the dashboard as
    // "unauthenticated", since the server has no way to backfill.
    if (typeof enrich === "function" && id && cacheKey) {
      const cached = this.enrichCache.get(cacheKey);
      if (cached) {
        return {
          ...rest,
          project: { ...baseOwner, ...cached },
        } as ResolvedSetup;
      }
      try {
        const enriched = await enrich(id);
        if (enriched && typeof enriched === "object") {
          this.enrichCache.set(cacheKey, enriched as Record<string, unknown>);
          return {
            ...rest,
            project: { ...baseOwner, ...enriched },
          } as ResolvedSetup;
        }
      } catch {
        // Enrichment failure must not break the request path.
      }
    }

    // No enrich ran (missing id, no enrich fn, or it returned nothing):
    // ship just the id so the dashboard can still group by it.
    return { ...rest, project: baseOwner } as ResolvedSetup;
  }

  /** Redact + truncate, then enqueue. */
  record(captured: CapturedRequest) {
    // A stub ships as if no body had been captured (SAMPLE-034). Dropping
    // them here, before redaction, skips the parse work for exactly the
    // requests the customer asked to send less of.
    if (captured.sampled) {
      captured = {
        ...captured,
        request: { ...captured.request, body: undefined },
        response: { ...captured.response, body: undefined },
      };
    }
    // Redacting a body parses it and measuring it copies it, both in
    // proportion to its size. With bodies off the result is thrown away
    // below, so skip the work. The one reader left is the fingerprint of
    // an error the adapter did not already fingerprint, which must see
    // the same redacted response body it sees with bodies on (CAPTURE-005).
    const readsResponseBody =
      this.captureBodies ||
      (!captured.errorFingerprint && captured.response.status >= 400);
    const sanitized: CapturedRequest = {
      ...captured,
      request: {
        ...captured.request,
        url: redactUrl(captured.request.url, this.redactOpts.queryParams),
        headers: redactHeaders(
          captured.request.headers,
          this.redactOpts.headers,
        ),
        body: this.captureBodies
          ? truncateBody(
              redactBody(
                captured.request.body,
                captured.request.headers["content-type"],
                this.redactOpts.bodyKeys,
              ),
              MAX_BODY_BYTES,
            )
          : undefined,
      },
      response: {
        ...captured.response,
        headers: redactHeaders(
          captured.response.headers,
          this.redactOpts.headers,
        ),
        body: readsResponseBody
          ? truncateBody(
              redactBody(
                captured.response.body,
                captured.response.headers["content-type"],
                this.redactOpts.bodyKeys,
              ),
              MAX_BODY_BYTES,
            )
          : undefined,
      },
    };
    // Fingerprint errors only. The server treats an empty fingerprint as
    // "this was a successful response" and skips error grouping.
    //
    // Reuse a fingerprint already attached by the adapter — adapters
    // compute it pre-response so they can look up an Agent Recovery
    // message; recomputing here would do redundant string work on the
    // upload path.
    if (
      !sanitized.errorFingerprint &&
      sanitized.response.status >= 400
    ) {
      sanitized.errorFingerprint = this.computeFingerprint(sanitized);
    }
    // Dropped last, so the fingerprint above ran on exactly what it runs on
    // with bodies on (CAPTURE-004, CAPTURE-005).
    this.uploader.push(
      this.captureBodies
        ? sanitized
        : {
            ...sanitized,
            request: { ...sanitized.request, body: undefined },
            response: { ...sanitized.response, body: undefined },
          },
    );
  }

  async flush() {
    await this.uploader.flush();
  }
}
