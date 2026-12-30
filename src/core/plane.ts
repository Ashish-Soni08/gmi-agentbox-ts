import {
  buildUrl,
  type HttpMethod,
  type HttpResponse,
  type HttpStreamResponse,
  type HttpTransport,
  type QueryParams,
  type QueryValue,
} from "./http.js";

export interface PlaneRequestOptions {
  readonly query?: QueryParams | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | string | FormData | null | undefined;
  readonly json?: unknown;
  readonly idempotencyKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PlaneClientConfig {
  readonly transport: HttpTransport;
  readonly baseUrl: string;
  readonly authHeaders: () => Record<string, string>;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

export class PlaneClient {
  readonly transport: HttpTransport;
  readonly baseUrl: string;
  readonly authHeaders: () => Record<string, string>;
  readonly sleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now: (() => number) | undefined;

  constructor(config: PlaneClientConfig) {
    this.transport = config.transport;
    this.baseUrl = config.baseUrl;
    this.authHeaders = config.authHeaders;
    this.sleep = config.sleep;
    this.now = config.now;
  }

  request(
    method: HttpMethod,
    path: string,
    options?: PlaneRequestOptions,
  ): Promise<HttpResponse> {
    const baseHeaders = this.authHeaders();
    const headers = options?.headers ? { ...baseHeaders, ...options.headers } : baseHeaders;
    return this.transport.request({
      method,
      url: buildUrl(this.baseUrl, path, options?.query),
      headers,
      body: options?.body,
      json: options?.json,
      idempotencyKey: options?.idempotencyKey,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
  }

  requestStream(
    method: HttpMethod,
    path: string,
    options?: PlaneRequestOptions,
  ): Promise<HttpStreamResponse> {
    const baseHeaders = this.authHeaders();
    const headers = options?.headers ? { ...baseHeaders, ...options.headers } : baseHeaders;
    return this.transport.requestStream({
      method,
      url: buildUrl(this.baseUrl, path, options?.query),
      headers,
      body: options?.body,
      json: options?.json,
      idempotencyKey: options?.idempotencyKey,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
  }
}

export function withMetadataQuery(
  base: Record<string, QueryValue>,
  metadata?: Readonly<Record<string, string>>,
): QueryParams {
  if (!metadata) {
    return base;
  }
  const merged: Record<string, QueryValue> = { ...base };
  for (const [key, value] of Object.entries(metadata)) {
    merged[`metadata[${key}]`] = value;
  }
  return merged;
}

export function buildMultipartFileForm(
  content: string | Uint8Array | Blob,
  filename: string,
  contentType = "application/octet-stream",
): FormData {
  let blob: Blob;
  if (content instanceof Blob) {
    blob = content;
  } else if (typeof content === "string") {
    blob = new Blob([content], { type: contentType });
  } else if (
    content.buffer instanceof ArrayBuffer &&
    content.byteOffset === 0 &&
    content.byteLength === content.buffer.byteLength
  ) {
    blob = new Blob([content.buffer], { type: contentType });
  } else {
    const copy = new Uint8Array(content.byteLength);
    copy.set(content);
    blob = new Blob([copy], { type: contentType });
  }

  const form = new FormData();
  form.append("file", blob, filename);
  return form;
}

export function readEnv(name: string): string | undefined {
  if (typeof process === "undefined" || typeof process.env === "undefined") {
    return undefined;
  }
  return process.env[name];
}

export function combineAbortSignals(
  ...candidates: readonly (AbortSignal | undefined)[]
): AbortSignal | undefined {
  const signals = candidates.filter((s): s is AbortSignal => s !== undefined);
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];

  const abortSignalCtor = AbortSignal as typeof AbortSignal & {
    any?: (inputs: Iterable<AbortSignal>) => AbortSignal;
  };
  if (typeof abortSignalCtor.any === "function") {
    return abortSignalCtor.any(signals);
  }

  // Fallback for Node 20.0-20.2 where AbortSignal.any is unavailable.
  const controller = new AbortController();
  const cleanup = (): void => {
    for (const s of signals) {
      s.removeEventListener("abort", onAbort);
    }
  };
  const onAbort = (event: Event): void => {
    const target = event.target as AbortSignal | null;
    cleanup();
    controller.abort(target?.reason);
  };
  for (const s of signals) {
    if (s.aborted) {
      cleanup();
      controller.abort(s.reason);
      return controller.signal;
    }
    s.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}
