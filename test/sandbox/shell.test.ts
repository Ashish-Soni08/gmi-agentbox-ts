import { describe, expect, it } from "vitest";
import {
  SandboxClient,
  TransportError,
  ValidationError,
  type WebSocketLike,
} from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("SandboxShell (HTTP lifecycle + binary-frame WS adapter)", () => {
  it("handles POST /shell (202 creating & 200 ready), resize/close control, and zero-dep WS attach", async () => {
    let launchCount = 0;

    const dpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/shell") {
        launchCount += 1;
        if (launchCount === 1) {
          sendJson(res, 202, {
            request_id: "sh-1",
            sandbox_key: "k1",
            status: "creating",
            code: "Shell.Creating",
          });
          return;
        }
        sendJson(res, 200, {
          request_id: "sh-2",
          sandbox_key: "k1",
          status: "ready",
          connect_url: "/shell/connect",
        });
        return;
      }

      if (req.method === "POST" && req.path === "/shell/control") {
        const body = req.json as { action: string };
        sendJson(res, 200, {
          request_id: "sh-ctrl",
          sandbox_key: "k1",
          status: body.action === "close" ? "closed" : "attached",
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    const cpServer = await startMockServer((_req, res) => {
      sendJson(res, 201, {
        request_id: "cp-1",
        data: {
          id: "sb-1",
          sandbox_key: "k1",
          domain: "sandbox.gmi.local",
          sandbox_access_token: "dp-shell-tok",
          state: "running",
        },
      });
    });

    try {
      const client = new SandboxClient({
        apiKey: "cp-key",
        baseUrl: cpServer.url,
        dataPlaneUrlBuilder: () => dpServer.url,
      });
      const sb = await client.sandboxes.create({ templateId: "tpl-1" });

      const creating = await sb.shell.launch();
      expect(creating.accepted).toBe(true);
      expect(creating.status).toBe("creating");
      expect(creating.code).toBe("Shell.Creating");

      const ready = await sb.shell.launch();
      expect(ready.accepted).toBe(false);
      expect(ready.status).toBe("ready");
      expect(ready.connectUrl).toBe("/shell/connect");

      // Resize validation + success
      await expect(sb.shell.resize({ cols: 0, rows: 24 })).rejects.toThrow(ValidationError);
      await expect(sb.shell.resize({ cols: 1001, rows: 24 })).rejects.toThrow(ValidationError);
      const resized = await sb.shell.resize({ cols: 120, rows: 40 });
      expect(resized.status).toBe("attached");

      // Zero-dep WS adapter test with a test double WebSocket
      let capturedUrl = "";
      let capturedHeaders: Record<string, string> | undefined;
      const sentFrames: Array<Uint8Array | ArrayBuffer | string> = [];
      const listeners = new Map<string, Set<(evt: unknown) => void>>();

      class FakeWebSocket implements WebSocketLike {
        binaryType = "blob";
        readyState = 1;
        constructor(url: string, opts?: string | string[] | Record<string, unknown>) {
          capturedUrl = url;
          if (opts && typeof opts === "object" && !Array.isArray(opts)) {
            capturedHeaders = (opts as { headers?: Record<string, string> }).headers;
          }
          queueMicrotask(() => {
            for (const fn of listeners.get("open") ?? []) fn({});
          });
        }
        send(data: Uint8Array | ArrayBuffer | string): void {
          sentFrames.push(data);
        }
        close(): void {
          for (const fn of listeners.get("close") ?? []) fn({ code: 1000, reason: "bye" });
        }
        addEventListener(type: string, listener: (event: unknown) => void): void {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(listener);
        }
        removeEventListener(type: string, listener: (event: unknown) => void): void {
          listeners.get(type)?.delete(listener);
        }
      }

      const session = await sb.shell.attach({
        connectUrl: ready.connectUrl,
        WebSocket: FakeWebSocket,
      });
      expect(capturedUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/shell\/connect$/);
      expect(capturedHeaders).toEqual({ "X-Access-Token": "dp-shell-tok" });

      const received: string[] = [];
      session.onData((chunk) => received.push(new TextDecoder().decode(chunk)));

      // Send string -> encoded as binary Uint8Array frame
      session.send("ls\n");
      expect(sentFrames[0]).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(sentFrames[0] as Uint8Array)).toBe("ls\n");

      // Simulate server binary PTY frame
      const payload = new TextEncoder().encode("file1.txt\r\n");
      for (const fn of listeners.get("message") ?? []) {
        fn({ data: payload.buffer });
      }
      expect(received).toEqual(["file1.txt\r\n"]);
      session.close();

      const closed = await sb.shell.close();
      expect(closed.status).toBe("closed");
    } finally {
      await Promise.all([cpServer.close(), dpServer.close()]);
    }
  });

  it("preserves wss://, rejects cross-origin/downgrade connectUrl, buffers early frames, and rejects pre-open close", async () => {
    const cpServer = await startMockServer((_req, res) => {
      sendJson(res, 201, {
        request_id: "cp-1",
        data: {
          id: "sb-wss",
          sandbox_key: "k1",
          domain: "sandbox.gmi.cloud",
          sandbox_access_token: "secret-dp-token",
          state: "running",
        },
      });
    });

    try {
      const client = new SandboxClient({
        apiKey: "cp-key",
        baseUrl: cpServer.url,
        // Use real default https:// dataPlaneUrlBuilder -> https://k1.sandbox.gmi.cloud
      });
      const sb = await client.sandboxes.create({ templateId: "tpl-1" });

      let ctorCalls = 0;
      let capturedUrl = "";
      let binaryTypeAtOpen = "";

      class WssFakeSocket implements WebSocketLike {
        binaryType = "blob";
        readyState = 1;
        private readonly listeners = new Map<string, Set<(evt: unknown) => void>>();

        constructor(url: string) {
          ctorCalls += 1;
          capturedUrl = url;
          queueMicrotask(() => {
            binaryTypeAtOpen = this.binaryType;
            for (const fn of this.listeners.get("open") ?? []) fn({});
            // Immediately emit an early binary frame in the same tick as "open"
            const early = new TextEncoder().encode("welcome-banner\n");
            for (const fn of this.listeners.get("message") ?? []) {
              fn({ data: early.buffer });
            }
          });
        }
        send(): void {}
        close(): void {}
        addEventListener(type: string, listener: (event: unknown) => void): void {
          let set = this.listeners.get(type);
          if (!set) {
            set = new Set();
            this.listeners.set(type, set);
          }
          set.add(listener);
        }
        removeEventListener(type: string, listener: (event: unknown) => void): void {
          this.listeners.get(type)?.delete(listener);
        }
      }

      // 1. Cross-origin, scheme-relative, TLS downgrade, and non-ws schemes MUST fail BEFORE constructing socket
      for (const badUrl of [
        "https://attacker.example/steal",
        "wss://attacker.example/steal",
        "//attacker.example/steal",
        "ws://k1.sandbox.gmi.cloud/shell/connect",
        "http://k1.sandbox.gmi.cloud/shell/connect",
        "javascript:alert(1)",
      ]) {
        await expect(
          sb.shell.attach({ connectUrl: badUrl, WebSocket: WssFakeSocket }),
        ).rejects.toThrow(ValidationError);
      }
      expect(ctorCalls).toBe(0);

      // 2. Existing wss:// same-origin URL MUST stay wss:// (never downgraded to ws://)
      //    and binaryType must be set before "open", and early frames must not be dropped.
      const session = await sb.shell.attach({
        connectUrl: "wss://k1.sandbox.gmi.cloud/shell/connect?token=ok",
        WebSocket: WssFakeSocket,
      });
      expect(capturedUrl).toBe("wss://k1.sandbox.gmi.cloud/shell/connect?token=ok");
      expect(binaryTypeAtOpen).toBe("arraybuffer");

      const earlyChunks: string[] = [];
      session.onData((chunk) => earlyChunks.push(new TextDecoder().decode(chunk)));
      expect(earlyChunks).toEqual(["welcome-banner\n"]);

      // 3. Pre-open close without error rejects cleanly instead of hanging
      class PreOpenCloseSocket implements WebSocketLike {
        binaryType = "blob";
        readyState = 3;
        private readonly listeners = new Map<string, Set<(evt: unknown) => void>>();
        constructor() {
          queueMicrotask(() => {
            for (const fn of this.listeners.get("close") ?? []) {
              fn({ code: 1008, reason: "policy violation" });
            }
          });
        }
        send(): void {}
        close(): void {}
        addEventListener(type: string, listener: (event: unknown) => void): void {
          let set = this.listeners.get(type);
          if (!set) {
            set = new Set();
            this.listeners.set(type, set);
          }
          set.add(listener);
        }
        removeEventListener(type: string, listener: (event: unknown) => void): void {
          this.listeners.get(type)?.delete(listener);
        }
      }

      await expect(
        sb.shell.attach({ connectUrl: "/shell/connect", WebSocket: PreOpenCloseSocket }),
      ).rejects.toThrow(TransportError);
    } finally {
      await cpServer.close();
    }
  });
});
