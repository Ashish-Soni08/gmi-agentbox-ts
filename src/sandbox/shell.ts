import { TransportError, ValidationError } from "../core/errors.js";
import { buildUrl, type HttpTransport } from "../core/http.js";
import { assertPositiveInteger } from "../core/validation.js";
import type { DataPlaneDeps } from "./commands.js";
import { decodeShellControl, decodeShellLaunch } from "./decoders.js";
import type {
  DataPlaneConnection,
  RequestOptions,
  ShellAttachOptions,
  ShellControlInput,
  ShellControlResult,
  ShellLaunchResult,
  WebSocketConstructor,
  WebSocketLike,
} from "./types.js";

export class SandboxShellSession {
  private readonly socket: WebSocketLike;
  private readonly dataListeners = new Set<(chunk: Uint8Array) => void>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();
  private readonly errorListeners = new Set<(error: unknown) => void>();

  constructor(socket: WebSocketLike) {
    this.socket = socket;
    this.socket.binaryType = "arraybuffer";

    this.socket.addEventListener("message", (rawEvent: unknown) => {
      const evt = rawEvent as { data?: unknown };
      if (evt.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(evt.data);
        for (const fn of this.dataListeners) fn(bytes);
      } else if (evt.data instanceof Uint8Array) {
        for (const fn of this.dataListeners) fn(evt.data);
      }
    });

    this.socket.addEventListener("close", (rawEvent: unknown) => {
      const evt = rawEvent as { code?: number; reason?: string };
      const code = typeof evt.code === "number" ? evt.code : 1000;
      const reason = typeof evt.reason === "string" ? evt.reason : "";
      for (const fn of this.closeListeners) fn(code, reason);
    });

    this.socket.addEventListener("error", (rawEvent: unknown) => {
      for (const fn of this.errorListeners) fn(rawEvent);
    });
  }

  /**
   * Sends raw PTY input as a binary WebSocket frame (Sandbox v2 requires binary frames only).
   */
  send(data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.socket.send(bytes);
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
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

export class SandboxShell {
  private readonly transport: HttpTransport;
  private readonly connection: DataPlaneConnection;

  constructor(deps: DataPlaneDeps) {
    this.transport = deps.transport;
    this.connection = deps.connection;
  }

  private dpHeaders(): Record<string, string> {
    return {
      Accept: "application/json",
      "X-Access-Token": this.connection.accessToken,
    };
  }

  async launch(options?: RequestOptions): Promise<ShellLaunchResult> {
    const resp = await this.transport.request({
      method: "POST",
      url: buildUrl(this.connection.dataPlaneUrl, "/shell"),
      headers: this.dpHeaders(),
      json: {},
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeShellLaunch(resp.body, resp.status);
  }

  async control(input: ShellControlInput, options?: RequestOptions): Promise<ShellControlResult> {
    if (input.action === "resize") {
      assertPositiveInteger(input.cols, "cols", 1, 1000);
      assertPositiveInteger(input.rows, "rows", 1, 1000);
    }

    const body =
      input.action === "resize"
        ? { action: "resize", cols: input.cols, rows: input.rows }
        : { action: "close" };

    const resp = await this.transport.request({
      method: "POST",
      url: buildUrl(this.connection.dataPlaneUrl, "/shell/control"),
      headers: this.dpHeaders(),
      json: body,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeShellControl(resp.body);
  }

  async resize(
    size: { readonly cols: number; readonly rows: number },
    options?: RequestOptions,
  ): Promise<ShellControlResult> {
    return this.control({ action: "resize", cols: size.cols, rows: size.rows }, options);
  }

  async close(options?: RequestOptions): Promise<ShellControlResult> {
    return this.control({ action: "close" }, options);
  }

  /**
   * Zero-dependency WebSocket adapter for attaching to the Sandbox v2 binary-frame PTY shell.
   * Pass a custom `WebSocket` constructor (e.g. `ws` or a test double) that supports custom headers,
   * or rely on a runtime WebSocket supporting `{ headers: { "X-Access-Token": ... } }`.
   */
  async attach(options?: ShellAttachOptions): Promise<SandboxShellSession> {
    const connectPath = options?.connectUrl ?? "/shell/connect";
    const httpUrl = new URL(connectPath, `${this.connection.dataPlaneUrl}/`);
    httpUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = httpUrl.toString();

    const WsCtor =
      options?.WebSocket ??
      (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WsCtor) {
      throw new ValidationError(
        "No WebSocket constructor available; pass { WebSocket } (e.g. from the 'ws' package) to shell.attach()",
      );
    }

    const socket = new WsCtor(wsUrl, {
      headers: {
        "X-Access-Token": this.connection.accessToken,
      },
    });

    await new Promise<void>((resolve, reject) => {
      if (options?.signal?.aborted) {
        socket.close();
        reject(new TransportError("Shell attach aborted", { phase: "connect", cause: options.signal.reason }));
        return;
      }

      const cleanup = (): void => {
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        options?.signal?.removeEventListener("abort", onAbort);
      };

      const onOpen = (): void => {
        cleanup();
        resolve();
      };
      const onError = (err: unknown): void => {
        cleanup();
        reject(new TransportError("WebSocket shell connection failed", { phase: "connect", cause: err }));
      };
      const onAbort = (): void => {
        cleanup();
        socket.close();
        reject(new TransportError("Shell attach aborted", { phase: "connect", cause: options?.signal?.reason }));
      };

      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
      options?.signal?.addEventListener("abort", onAbort, { once: true });
    });

    return new SandboxShellSession(socket);
  }
}
