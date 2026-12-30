import { isRecord } from "./decode.js";
import {
  ApiError,
  TransportError,
  ValidationError,
  type TransportErrorPhase,
} from "./errors.js";
import { combineAbortSignals } from "./plane.js";
import { assertValidHeaderValue, originOf } from "./validation.js";

export const MAX_REDIRECTS = 5;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = ["authorization", "cookie", "x-access-token"] as const;
const PRE_WRITE_CONNECT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

export type QueryValue =
  | string
  | number
  | boolean
  | readonly string[]
  | undefined
  | null;

export type QueryParams = Readonly<Record<string, QueryValue>>;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type ErrorParser = (statusCode: number, bodyBytes: Uint8Array) => ApiError;

export interface TelemetryEvent {
  readonly type: "request_start" | "request_end" | "request_retry" | "request_error";
  readonly method: HttpMethod;
  readonly url: string;
  readonly attempt: number;
  readonly statusCode?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly error?: unknown;
}

export interface HttpTransportConfig {
  readonly fetch?: FetchLike | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly retryOnHttpStatus?: ((statusCode: number, attempt: number) => boolean) | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly random?: (() => number) | undefined;
  readonly onTelemetry?: ((event: TelemetryEvent) => void) | undefined;
  readonly errorParser: ErrorParser;
}

export interface HttpRequestOptions {
  readonly method: HttpMethod;
  readonly url: string;
  readonly query?: QueryParams | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | string | FormData | null | undefined;
  readonly json?: unknown;
  readonly idempotencyKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly url: string;
}

export interface HttpStreamResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly stream: ReadableStream<Uint8Array>;
  readonly url: string;
}

interface PreparedRequest {
  readonly parsedUrl: URL;
  readonly targetUrl: string;
  readonly baseHeaders: Headers;
  readonly body: BodyInit | null;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new TransportError("Request aborted", { phase: null, cause: signal.reason }),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new TransportError("Request aborted", { phase: null, cause: signal?.reason }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function buildUrl(baseUrl: string, path: string, query?: QueryParams): string {
  const url =
    path.length === 0
      ? new URL(baseUrl)
      : new URL(`${baseUrl.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, item);
        }
      } else if (typeof value === "string") {
        if (value.length > 0 || key.startsWith("metadata[")) {
          url.searchParams.append(key, value);
        }
      } else {
        url.searchParams.append(key, String(value));
      }
    }
  }
  return url.toString();
}

function extractErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 8 || error === null || error === undefined) {
    return undefined;
  }
  if (error instanceof Error) {
    const errWithCode = error as Error & { code?: unknown; cause?: unknown };
    if (typeof errWithCode.code === "string") {
      return errWithCode.code;
    }
    if (errWithCode.cause !== undefined) {
      return extractErrorCode(errWithCode.cause, depth + 1);
    }
    return undefined;
  }
  if (isRecord(error)) {
    if (typeof error["code"] === "string") {
      return error["code"];
    }
    if (error["cause"] !== undefined) {
      return extractErrorCode(error["cause"], depth + 1);
    }
  }
  return undefined;
}

function classifyFetchError(error: unknown, isBodyRead: boolean): TransportError {
  if (error instanceof TransportError) {
    return error;
  }

  // Default to "read" so unknown or post-write socket drops (e.g. UND_ERR_SOCKET)
  // are never mistaken for pre-write connect failures.
  let phase: TransportErrorPhase = "read";
  const message = error instanceof Error ? error.message : String(error);

  if (!isBodyRead && error instanceof Error) {
    const causeCode = extractErrorCode(error);
    if (causeCode !== undefined) {
      if (PRE_WRITE_CONNECT_CODES.has(causeCode)) {
        phase = "connect";
      }
    } else if (error.name !== "TimeoutError" && error.name !== "AbortError") {
      const lower = message.toLowerCase();
      if (
        lower.includes("econnrefused") ||
        lower.includes("enotfound") ||
        lower.includes("eai_again") ||
        lower.includes("ehostunreach") ||
        lower.includes("enetunreach")
      ) {
        phase = "connect";
      }
    }
  }

  return new TransportError(message, { phase, cause: error });
}

function shouldRetryTransportError(
  method: HttpMethod,
  phase: TransportErrorPhase,
  hasIdempotencyKey: boolean,
  callerAborted: boolean,
): boolean {
  if (callerAborted || phase === null) {
    return false;
  }
  if (method === "GET" || method === "HEAD") {
    return true;
  }
  if (method === "DELETE") {
    // Never retry DELETE on read/write failures to avoid masking a succeeded delete with 404.
    return phase === "connect";
  }
  if (phase === "connect") {
    return true;
  }
  return hasIdempotencyKey;
}

function prepareBody(options: HttpRequestOptions, headers: Headers): BodyInit | null {
  if (options.json !== undefined) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return JSON.stringify(options.json);
  }
  if (options.body === undefined || options.body === null) {
    return null;
  }
  if (options.body instanceof Uint8Array) {
    return options.body as unknown as BodyInit;
  }
  return options.body;
}

function prepareRequest(options: HttpRequestOptions): PreparedRequest {
  let targetUrl: string;
  try {
    targetUrl = options.query ? buildUrl(options.url, "", options.query) : options.url;
  } catch (cause) {
    throw new TransportError(`Invalid request URL: ${options.url}`, { phase: null, cause });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch (cause) {
    throw new TransportError(`Invalid request URL: ${targetUrl}`, { phase: null, cause });
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new TransportError(`Unsupported URL scheme: ${parsedUrl.protocol}`, {
      phase: null,
    });
  }

  const baseHeaders = new Headers();
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      assertValidHeaderValue(v, `header "${k}"`);
      baseHeaders.set(k, v);
    }
  }
  if (options.idempotencyKey !== undefined && options.idempotencyKey.length > 0) {
    assertValidHeaderValue(options.idempotencyKey, "idempotencyKey");
    baseHeaders.set("Idempotency-Key", options.idempotencyKey);
  }

  const body = prepareBody(options, baseHeaders);
  return {
    parsedUrl,
    targetUrl: parsedUrl.toString(),
    baseHeaders,
    body,
  };
}

function buildCombinedSignal(
  timeoutMs: number | undefined,
  callerSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  const timeoutSignal =
    timeoutMs !== undefined && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  return combineAbortSignals(timeoutSignal, callerSignal);
}

export class HttpTransport {
  private readonly fetchImpl: FetchLike;
  private readonly defaultTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryOnHttpStatus: (statusCode: number, attempt: number) => boolean;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly onTelemetry: ((event: TelemetryEvent) => void) | undefined;
  private readonly errorParser: ErrorParser;

  constructor(config: HttpTransportConfig) {
    this.fetchImpl = config.fetch ?? globalThis.fetch;
    this.defaultTimeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? 150;
    this.retryOnHttpStatus = config.retryOnHttpStatus ?? (() => false);
    this.sleepFn = config.sleep ?? defaultSleep;
    this.randomFn = config.random ?? Math.random;
    this.onTelemetry = config.onTelemetry;
    this.errorParser = config.errorParser;
  }

  /**
   * Creates a zero-retry sibling transport inheriting this transport's fetch, timeout, and telemetry
   * configuration (used for presigned staging uploads).
   */
  withOverrides(overrides: Partial<HttpTransportConfig>): HttpTransport {
    return new HttpTransport({
      fetch: overrides.fetch ?? this.fetchImpl,
      timeoutMs: overrides.timeoutMs ?? this.defaultTimeoutMs,
      maxRetries: overrides.maxRetries ?? this.maxRetries,
      retryBaseDelayMs: overrides.retryBaseDelayMs ?? this.retryBaseDelayMs,
      retryOnHttpStatus: overrides.retryOnHttpStatus ?? this.retryOnHttpStatus,
      sleep: overrides.sleep ?? this.sleepFn,
      random: overrides.random ?? this.randomFn,
      onTelemetry: overrides.onTelemetry ?? this.onTelemetry,
      errorParser: overrides.errorParser ?? this.errorParser,
    });
  }

  async request(options: HttpRequestOptions): Promise<HttpResponse> {
    // Validate URL, headers, idempotencyKey, and serialize body once before entering retries.
    const prepared = prepareRequest(options);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const hasIdempotencyKey =
      options.idempotencyKey !== undefined && options.idempotencyKey.length > 0;
    const totalAttempts = Math.max(1, this.maxRetries + 1);

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const startTime = Date.now();
      this.onTelemetry?.({
        type: "request_start",
        method: options.method,
        url: prepared.targetUrl,
        attempt,
      });

      try {
        const signal = buildCombinedSignal(timeoutMs, options.signal);
        const { response, finalUrl } = await this.executeWithRedirects(
          options.method,
          prepared,
          signal,
        );

        let bodyBytes: Uint8Array;
        try {
          const ab = await response.arrayBuffer();
          bodyBytes = new Uint8Array(ab);
        } catch (readError) {
          throw classifyFetchError(readError, true);
        }

        const durationMs = Date.now() - startTime;

        if (response.status >= 300) {
          const apiError = this.errorParser(response.status, bodyBytes);
          const isRetryableStatus =
            response.status === 429 || (response.status >= 500 && response.status !== 501);
          const canRetryStatus =
            attempt < totalAttempts &&
            isRetryableStatus &&
            !(options.signal?.aborted ?? false) &&
            this.retryOnHttpStatus(response.status, attempt);

          if (canRetryStatus) {
            this.onTelemetry?.({
              type: "request_retry",
              method: options.method,
              url: finalUrl,
              attempt,
              statusCode: response.status,
              durationMs,
              error: apiError,
            });
            await this.backoff(attempt, options.signal);
            continue;
          }

          this.onTelemetry?.({
            type: "request_error",
            method: options.method,
            url: finalUrl,
            attempt,
            statusCode: response.status,
            durationMs,
            error: apiError,
          });
          throw apiError;
        }

        this.onTelemetry?.({
          type: "request_end",
          method: options.method,
          url: finalUrl,
          attempt,
          statusCode: response.status,
          durationMs,
        });

        return {
          status: response.status,
          headers: response.headers,
          body: bodyBytes,
          url: finalUrl,
        };
      } catch (error) {
        if (error instanceof ApiError || error instanceof ValidationError) {
          throw error;
        }

        const transportError = classifyFetchError(error, false);
        const canRetry =
          attempt < totalAttempts &&
          shouldRetryTransportError(
            options.method,
            transportError.phase,
            hasIdempotencyKey,
            options.signal?.aborted ?? false,
          );

        if (canRetry) {
          this.onTelemetry?.({
            type: "request_retry",
            method: options.method,
            url: prepared.targetUrl,
            attempt,
            durationMs: Date.now() - startTime,
            error: transportError,
          });
          await this.backoff(attempt, options.signal);
          continue;
        }

        this.onTelemetry?.({
          type: "request_error",
          method: options.method,
          url: prepared.targetUrl,
          attempt,
          durationMs: Date.now() - startTime,
          error: transportError,
        });
        throw transportError;
      }
    }

    throw new TransportError("Request failed after exhausting retry attempts");
  }

  async requestStream(options: HttpRequestOptions): Promise<HttpStreamResponse> {
    const prepared = prepareRequest(options);
    // Streaming requests deliberately omit per-request timeout so long-lived SSE streams are not cut.
    const { response, finalUrl } = await this.executeWithRedirects(
      options.method,
      prepared,
      options.signal,
    );

    if (response.status >= 300) {
      let bodyBytes: Uint8Array;
      try {
        bodyBytes = new Uint8Array(await response.arrayBuffer());
      } catch {
        bodyBytes = new Uint8Array(0);
      }
      throw this.errorParser(response.status, bodyBytes);
    }

    if (response.body === null) {
      throw new TransportError("Streaming response contained no readable body", { phase: "read" });
    }

    return {
      status: response.status,
      headers: response.headers,
      stream: response.body,
      url: finalUrl,
    };
  }

  private async executeWithRedirects(
    initialMethod: HttpMethod,
    prepared: PreparedRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ response: Response; finalUrl: string }> {
    const originalOrigin = originOf(prepared.parsedUrl);
    const headers = new Headers(prepared.baseHeaders);
    let method: HttpMethod = initialMethod;
    let body = prepared.body;
    let currentUrl = prepared.targetUrl;

    for (let redirects = 0; ; redirects += 1) {
      let response: Response;
      try {
        const init: RequestInit = {
          method,
          headers,
          redirect: "manual",
        };
        if (body !== null && method !== "GET" && method !== "HEAD") {
          init.body = body;
        }
        if (signal !== undefined) {
          init.signal = signal;
        }
        response = await this.fetchImpl(currentUrl, init);
      } catch (fetchError) {
        throw classifyFetchError(fetchError, false);
      }

      if (!REDIRECT_STATUSES.has(response.status)) {
        return { response, finalUrl: currentUrl };
      }

      const location = response.headers.get("location");
      if (!location) {
        return { response, finalUrl: currentUrl };
      }

      // Drain/cancel redirect body to avoid leaking sockets.
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation errors on redirect response body.
      }

      if (redirects >= MAX_REDIRECTS) {
        throw new TransportError(`Stopped after ${MAX_REDIRECTS} redirects`, { phase: null });
      }

      let nextParsed: URL;
      try {
        nextParsed = new URL(location, currentUrl);
      } catch (cause) {
        throw new TransportError(`Invalid redirect Location URL: ${location}`, {
          phase: null,
          cause,
        });
      }

      if (nextParsed.protocol !== "http:" && nextParsed.protocol !== "https:") {
        throw new TransportError(`Unsupported redirect scheme "${nextParsed.protocol}"`, {
          phase: null,
        });
      }

      if (originOf(nextParsed) !== originalOrigin) {
        for (const sensitive of SENSITIVE_HEADERS) {
          headers.delete(sensitive);
        }
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === "POST")
      ) {
        method = "GET";
        body = null;
        headers.delete("content-type");
        headers.delete("content-length");
      }

      currentUrl = nextParsed.toString();
    }
  }

  private async backoff(attempt: number, signal?: AbortSignal): Promise<void> {
    const base = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
    const jitter = base * 0.5 * this.randomFn();
    await this.sleepFn(Math.round(base + jitter), signal);
  }
}
