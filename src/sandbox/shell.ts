import { assertPositiveInteger } from "../core/validation.js";
import {
  connectWebSocket,
  ManagedWebSocket,
  resolveSameOriginWebSocketUrl,
  type WebSocketLike,
} from "../core/websocket.js";
import { decodeShellControl, decodeShellLaunch } from "./decoders.js";
import type { DataPlaneDeps } from "./deps.js";
import type {
  RequestOptions,
  ShellAttachOptions,
  ShellControlInput,
  ShellControlResult,
  ShellLaunchResult,
} from "./types.js";

export class SandboxShellSession {
  private readonly socket: ManagedWebSocket;

  constructor(socket: ManagedWebSocket | WebSocketLike) {
    this.socket =
      socket instanceof ManagedWebSocket ? socket : new ManagedWebSocket(socket, "arraybuffer");
  }

  /**
   * Sends raw PTY input as a binary WebSocket frame (Sandbox v2 requires binary frames only).
   */
  send(data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.socket.send(bytes);
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    return this.socket.onMessage((data) => {
      if (data instanceof ArrayBuffer) {
        listener(new Uint8Array(data));
      } else if (data instanceof Uint8Array) {
        listener(data);
      }
    });
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    return this.socket.onClose(listener);
  }

  onError(listener: (error: unknown) => void): () => void {
    return this.socket.onError(listener);
  }

  close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }
}

export class SandboxShell {
  private readonly deps: DataPlaneDeps;

  constructor(deps: DataPlaneDeps) {
    this.deps = deps;
  }

  async launch(options?: RequestOptions): Promise<ShellLaunchResult> {
    const resp = await this.deps.plane.request("POST", "/shell", {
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

    const resp = await this.deps.plane.request("POST", "/shell/control", {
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
   * Enforces same-origin and matching TLS scheme before attaching `X-Access-Token`.
   */
  async attach(options?: ShellAttachOptions): Promise<SandboxShellSession> {
    const connectPath = options?.connectUrl ?? "/shell/connect";
    const wsUrl = resolveSameOriginWebSocketUrl(this.deps.connection.dataPlaneUrl, connectPath);

    const managed = await connectWebSocket({
      url: wsUrl,
      headers: {
        "X-Access-Token": this.deps.connection.accessToken,
      },
      binaryType: "arraybuffer",
      WebSocket: options?.WebSocket,
      signal: options?.signal,
      label: "shell.attach()",
    });

    return new SandboxShellSession(managed);
  }
}
