import {
  ApiError,
  TransportError,
  type TransportErrorPhase,
} from "./errors.js";
import { assertValidHeaderValue, originOf } from "./validation.js";

export const MAX_REDIRECTS = 5;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = ["authorization", "cookie", "x-access-token"] as const;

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
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${cleanBase}${cleanPath}`);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, item);
        }
      } else if (typeof value === "string") {
        if (value.length > 0) {
          url.searchParams.append(key, value);
        }
      } else {
        url.searchParams.append(key, String(value));
      }
    }
  }
  return url.toString();
}

function classifyFetchError(error: unknown, isBodyRead: boolean): TransportError {
  if (error instanceof TransportError) {
    return error;
  }

  let phase: TransportErrorPhase = isBodyRead ? "read" : "connect";
  const message = error instanceof Error ? error.message : String(error);

  if (!isBodyRead && error instanceof Error) {
    const lower = message.toLowerCase();
    const causeCode = extractErrorCode(error);
    if (
      error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      lower.includes("timeout") ||
      lower.includes("timed out") ||
      lower.includes("aborted") ||
      causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
      causeCode === "UND_ERR_BODY_TIMEOUT" ||
      causeCode === "ECONNRESET" ||
      causeCode === "EPIPE"
    ) {
      phase = "read";
    } else if (
      causeCode === "ECONNREFUSED" ||
      causeCode === "ENOTFOUND" ||
      causeCode === "EAI_AGAIN" ||
      causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
      lower.includes("connect") ||
      lower.includes("dns") ||
      lower.includes("enotfound") ||
      lower.includes("econnrefused")
    ) {
      phase = "connect";
    }
  }

  return new TransportError(message, { phase, cause: error });
}

function extractErrorCode(error: Error): string | undefined {
  const errWithCode = error as Error & { code?: unknown; cause?: unknown };
  if (typeof errWithCode.code === "string") {
    return errWithCode.code;
  }
  if (errWithCode.cause instanceof Error) {
    return extractErrorCode(errWithCode.cause);
  }
  return undefined;
}

function shouldRetryTransportError(
  method: HttpMethod,
  phase: TransportErrorPhase,
  hasIdempotencyKey: boolean,
  callerAborted: boolean,
): boolean {
  if (callerAborted) {
    return false;
  }
  if (method === "GET" || method === "HEAD") {
    return true;
  }
  if (method === "DELETE") {
    // Never retry DELETE on read timeout or write failures to avoid masking a succeeded delete with 404.
    return phase === "connect";
  }
  if (phase === "connect") {
    return true;
  }
  return hasIdempotencyKey;
}

function prepareBody(
  options: HttpRequestOptions,
  headers: Headers,
): BodyInit | null {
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

function buildCombinedSignal(
  timeoutMs: number | undefined,
  callerSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (timeoutMs !== undefined && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }
  if (callerSignal !== undefined) {
    signals.push(callerSignal);
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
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

  async request(options: HttpRequestOptions): Promise<HttpResponse> {
    const targetUrl = options.query ? buildUrl(options.url, "", options.query) : options.url;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const hasIdempotencyKey =
      options.idempotencyKey !== undefined && options.idempotencyKey.length > 0;
    const totalAttempts = Math.max(1, this.maxRetries + 1);

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const startTime = Date.now();
      this.onTelemetry?.({
        type: "request_start",
        method: options.method,
        url: targetUrl,
        attempt,
      });

      try {
        const signal = buildCombinedSignal(timeoutMs, options.signal);
        const { response, finalUrl } = await this.executeWithRedirects(
          options,
          targetUrl,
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
        this.onTelemetry?.({
          type: "request_end",
          method: options.method,
          url: finalUrl,
          attempt,
          statusCode: response.status,
          durationMs,
        });

        if (response.status >= 300) {
          const apiError = this.errorParser(response.status, bodyBytes);
          const canRetryStatus =
            attempt < totalAttempts &&
            response.status !== 501 &&
            response.status >= 429 &&
            !(options.signal?.aborted ?? false) &&
            this.retryOnHttpStatus(response.status, attempt);

          if (canRetryStatus) {
            this.onTelemetry?.({
              type: "request_retry",
              method: options.method,
              url: finalUrl,
              attempt,
              statusCode: response.status,
              error: apiError,
            });
            await this.backoff(attempt, options.signal);
            continue;
          }
          throw apiError;
        }

        return {
          status: response.status,
          headers: response.headers,
          body: bodyBytes,
          url: finalUrl,
        };
      } catch (error) {
        if (error instanceof ApiError) {
          this.onTelemetry?.({
            type: "request_error",
            method: options.method,
            url: targetUrl,
            attempt,
            statusCode: error.statusCode,
            error,
          });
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
            url: targetUrl,
            attempt,
            error: transportError,
          });
          await this.backoff(attempt, options.signal);
          continue;
        }

        this.onTelemetry?.({
          type: "request_error",
          method: options.method,
          url: targetUrl,
          attempt,
          error: transportError,
        });
        throw transportError;
      }
    }

    throw new TransportError("Request failed after exhausting retry attempts");
  }

  async requestStream(options: HttpRequestOptions): Promise<HttpStreamResponse> {
    const targetUrl = options.query ? buildUrl(options.url, "", options.query) : options.url;
    // Streaming requests deliberately omit per-request timeout so long-lived SSE streams are not cut.
    const { response, finalUrl } = await this.executeWithRedirects(
      options,
      targetUrl,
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
    options: HttpRequestOptions,
    initialUrl: string,
    signal: AbortSignal | undefined,
  ): Promise<{ response: Response; finalUrl: string }> {
    let parsedCurrent: URL;
    try {
      parsedCurrent = new URL(initialUrl);
    } catch (cause) {
      throw new TransportError(`Invalid request URL: ${initialUrl}`, { phase: "connect", cause });
    }
    if (parsedCurrent.protocol !== "http:" && parsedCurrent.protocol !== "https:") {
      throw new TransportError(`Unsupported URL scheme: ${parsedCurrent.protocol}`, {
        phase: "connect",
      });
    }

    const originalOrigin = originOf(parsedCurrent);
    const headers = new Headers();
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        assertValidHeaderValue(v, `header "${k}"`);
        headers.set(k, v);
      }
    }
    if (options.idempotencyKey !== undefined && options.idempotencyKey.length > 0) {
      assertValidHeaderValue(options.idempotencyKey, "idempotencyKey");
      headers.set("Idempotency-Key", options.idempotencyKey);
    }

    let method: HttpMethod = options.method;
    let body = prepareBody(options, headers);
    let currentUrl = parsedCurrent.toString();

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
        throw new TransportError(`Stopped after ${MAX_REDIRECTS} redirects`, { phase: "connect" });
      }

      let nextParsed: URL;
      try {
        nextParsed = new URL(location, currentUrl);
      } catch (cause) {
        throw new TransportError(`Invalid redirect Location URL: ${location}`, {
          phase: "connect",
          cause,
        });
      }

      if (nextParsed.protocol !== "http:" && nextParsed.protocol !== "https:") {
        throw new TransportError(`Unsupported redirect scheme "${nextParsed.protocol}"`, {
          phase: "connect",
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
