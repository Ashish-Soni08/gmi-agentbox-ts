import { isRecord } from "./decode.js";
import { TransportError, ValidationError } from "./errors.js";

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface WebSocketConstructor {
  new (
    url: string,
    protocolsOrOptions?: string | string[] | Record<string, unknown>,
  ): WebSocketLike;
}

const ALLOWED_WS_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

function isSecureProtocol(protocol: string): boolean {
  return protocol === "https:" || protocol === "wss:";
}

function effectivePort(url: URL): string {
  if (url.port.length > 0) {
    return url.port;
  }
  return isSecureProtocol(url.protocol) ? "443" : "80";
}

/**
 * Resolves `targetPathOrUrl` against `baseUrl`, maps `http:`/`ws:` -> `ws:` and `https:`/`wss:` -> `wss:`,
 * and rejects unknown schemes, TLS downgrades/mismatches, or cross-origin hosts so tokens are never leaked.
 */
export function resolveSameOriginWebSocketUrl(baseUrl: string, targetPathOrUrl: string): string {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch (cause) {
    throw new ValidationError(`Invalid WebSocket base URL: "${baseUrl}"`, { cause });
  }
  if (!ALLOWED_WS_PROTOCOLS.has(base.protocol)) {
    throw new ValidationError(`Unsupported WebSocket base URL scheme: "${base.protocol}"`);
  }

  const normalizedBase = `${baseUrl.replace(/\/+$/, "")}/`;
  let resolved: URL;
  try {
    resolved = new URL(targetPathOrUrl, normalizedBase);
  } catch (cause) {
    throw new ValidationError(`Invalid WebSocket connectUrl: "${targetPathOrUrl}"`, { cause });
  }

  if (!ALLOWED_WS_PROTOCOLS.has(resolved.protocol)) {
    throw new ValidationError(`Unsupported WebSocket connectUrl scheme: "${resolved.protocol}"`);
  }

  const baseSecure = isSecureProtocol(base.protocol);
  const resolvedSecure = isSecureProtocol(resolved.protocol);
  if (
    resolved.hostname.toLowerCase() !== base.hostname.toLowerCase() ||
    effectivePort(resolved) !== effectivePort(base) ||
    resolvedSecure !== baseSecure
  ) {
    throw new ValidationError(
      `WebSocket connectUrl must match the same origin and TLS security level as "${base.origin}"`,
    );
  }

  resolved.protocol = resolvedSecure ? "wss:" : "ws:";
  return resolved.toString();
}

export interface ConnectWebSocketOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly binaryType?: string | undefined;
  readonly WebSocket?: WebSocketConstructor | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly label?: string | undefined;
}

export class ManagedWebSocket {
  private readonly socket: WebSocketLike;
  private readonly messageListeners = new Set<(data: unknown) => void>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();
  private readonly errorListeners = new Set<(error: unknown) => void>();
  private readonly earlyMessages: unknown[] = [];

  constructor(socket: WebSocketLike, binaryType?: string) {
    this.socket = socket;
    if (binaryType !== undefined) {
      this.socket.binaryType = binaryType;
    }

    this.socket.addEventListener("message", (rawEvent: unknown) => {
      const data = isRecord(rawEvent) ? rawEvent["data"] : undefined;
      if (this.messageListeners.size === 0) {
        this.earlyMessages.push(data);
        return;
      }
      for (const fn of this.messageListeners) {
        fn(data);
      }
    });

    this.socket.addEventListener("close", (rawEvent: unknown) => {
      const code = isRecord(rawEvent) && typeof rawEvent["code"] === "number" ? rawEvent["code"] : 1000;
      const reason =
        isRecord(rawEvent) && typeof rawEvent["reason"] === "string" ? rawEvent["reason"] : "";
      for (const fn of this.closeListeners) {
        fn(code, reason);
      }
    });

    this.socket.addEventListener("error", (rawEvent: unknown) => {
      for (const fn of this.errorListeners) {
        fn(rawEvent);
      }
    });
  }

  send(data: Uint8Array | ArrayBuffer | string): void {
    this.socket.send(data);
  }

  onMessage(listener: (data: unknown) => void): () => void {
    this.messageListeners.add(listener);
    if (this.earlyMessages.length > 0) {
      const pending = this.earlyMessages.splice(0, this.earlyMessages.length);
      for (const item of pending) {
        for (const fn of this.messageListeners) {
          fn(item);
        }
      }
    }
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  onError(listener: (error: unknown) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }
}

export async function connectWebSocket(options: ConnectWebSocketOptions): Promise<ManagedWebSocket> {
  const label = options.label ?? "WebSocket shell";
  const WsCtor =
    options.WebSocket ??
    (globalThis as { readonly WebSocket?: WebSocketConstructor }).WebSocket;
  if (!WsCtor) {
    throw new ValidationError(
      `No WebSocket constructor available; pass { WebSocket } (e.g. from the 'ws' package) to ${label}`,
    );
  }

  if (options.signal?.aborted) {
    throw new TransportError(`${label} connection aborted`, {
      phase: "connect",
      cause: options.signal.reason,
    });
  }

  const socket = options.headers
    ? new WsCtor(options.url, { headers: options.headers })
    : new WsCtor(options.url);

  // Attach binaryType and event listeners synchronously before "open" can fire
  // so initial frames are never dropped or delivered as Blob.
  const managed = new ManagedWebSocket(socket, options.binaryType);

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onPreOpenClose);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onError = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new TransportError(`${label} connection failed`, { phase: "connect", cause: err }));
    };

    const onPreOpenClose = (rawEvent: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const code = isRecord(rawEvent) && typeof rawEvent["code"] === "number" ? rawEvent["code"] : 1006;
      const reason =
        isRecord(rawEvent) && typeof rawEvent["reason"] === "string" ? rawEvent["reason"] : "";
      const suffix = reason.length > 0 ? `: ${reason}` : "";
      reject(
        new TransportError(`${label} closed before opening (code=${code}${suffix})`, {
          phase: "connect",
        }),
      );
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.close();
      reject(
        new TransportError(`${label} connection aborted`, {
          phase: "connect",
          cause: options.signal?.reason,
        }),
      );
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onPreOpenClose);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });

  return managed;
}
