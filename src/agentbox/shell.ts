import type { SandboxId } from "../core/brands.js";
import { isRecord } from "../core/decode.js";
import { buildUrl } from "../core/http.js";
import type { PlaneClient } from "../core/plane.js";
import { assertPositiveInteger, encodePathSegment } from "../core/validation.js";
import {
  connectWebSocket,
  ManagedWebSocket,
  resolveSameOriginWebSocketUrl,
  type WebSocketLike,
} from "../core/websocket.js";
import type { AgentBoxShellMessage, AgentBoxShellOptions } from "./types.js";

export function decodeAgentBoxShellMessage(text: string): AgentBoxShellMessage {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && typeof parsed["type"] === "string" && parsed["type"].length > 0) {
      return {
        type: parsed["type"],
        data: typeof parsed["data"] === "string" ? parsed["data"] : undefined,
        message: typeof parsed["message"] === "string" ? parsed["message"] : undefined,
      };
    }
  } catch {
    // Plain text frame fallback, matching agentbox-sdk-go DecodeShellMessage
  }
  return { type: "", data: text };
}

export class AgentBoxShellSession {
  private readonly socket: ManagedWebSocket;

  constructor(socket: ManagedWebSocket | WebSocketLike) {
    this.socket = socket instanceof ManagedWebSocket ? socket : new ManagedWebSocket(socket);
  }

  sendInput(data: string): void {
    this.socket.send(JSON.stringify({ type: "stdin", data }));
  }

  resize(cols: number, rows: number): void {
    assertPositiveInteger(cols, "cols", 1);
    assertPositiveInteger(rows, "rows", 1);
    this.socket.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  onMessage(listener: (msg: AgentBoxShellMessage) => void): () => void {
    return this.socket.onMessage((data) => {
      if (typeof data === "string") {
        listener(decodeAgentBoxShellMessage(data));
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

export async function connectAgentBoxShell(
  plane: PlaneClient,
  sandboxId: SandboxId | string,
  options?: AgentBoxShellOptions,
): Promise<AgentBoxShellSession> {
  const encodedId = encodePathSegment(sandboxId, "sandboxId");
  const httpUrl = buildUrl(plane.baseUrl, `/tasks/${encodedId}/shell`);
  const wsUrl = resolveSameOriginWebSocketUrl(plane.baseUrl, httpUrl);

  const managed = await connectWebSocket({
    url: wsUrl,
    headers: plane.authHeaders(),
    WebSocket: options?.WebSocket,
    signal: options?.signal,
    label: "sandbox.shell()",
  });

  return new AgentBoxShellSession(managed);
}
