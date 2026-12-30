import { describe, expect, it } from "vitest";
import {
  HttpTransport,
  NotSupportedError,
  TransportError,
  parseSandboxV2Error,
  type TelemetryEvent,
} from "../../src/index.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("HttpTransport", () => {
  it("strips Authorization, Cookie, and X-Access-Token on cross-origin redirect", async () => {
    const targetServer = await startMockServer((req, res) => {
      sendJson(res, 200, {
        authorization: req.headers["authorization"] ?? null,
        cookie: req.headers["cookie"] ?? null,
        accessToken: req.headers["x-access-token"] ?? null,
        custom: req.headers["x-custom"] ?? null,
      });
    });

    const originServer = await startMockServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", `${targetServer.url}/landed`);
      res.end();
    });

    try {
      const transport = new HttpTransport({ errorParser: parseSandboxV2Error });
      const resp = await transport.request({
        method: "GET",
        url: `${originServer.url}/start`,
        headers: {
          Authorization: "Bearer super-secret",
          Cookie: "session=abc",
          "X-Access-Token": "dp-secret",
          "X-Custom": "keep-me",
        },
      });

      const body = JSON.parse(new TextDecoder().decode(resp.body)) as Record<string, unknown>;
      expect(body).toEqual({
        authorization: null,
        cookie: null,
        accessToken: null,
        custom: "keep-me",
      });
    } finally {
      await Promise.all([originServer.close(), targetServer.close()]);
    }
  });

  it("preserves credentials on same-origin redirect", async () => {
    const server = await startMockServer((req, res) => {
      if (req.path === "/step1") {
        res.statusCode = 307;
        res.setHeader("location", "/step2");
        res.end();
        return;
      }
      sendJson(res, 200, { auth: req.headers["authorization"] ?? null });
    });

    try {
      const transport = new HttpTransport({ errorParser: parseSandboxV2Error });
      const resp = await transport.request({
        method: "GET",
        url: `${server.url}/step1`,
        headers: { Authorization: "Bearer same-origin-token" },
      });
      const body = JSON.parse(new TextDecoder().decode(resp.body)) as Record<string, unknown>;
      expect(body["auth"]).toBe("Bearer same-origin-token");
    } finally {
      await server.close();
    }
  });

  it("stops after 5 redirects with TransportError", async () => {
    const server = await startMockServer((req, res) => {
      const n = Number(req.query.get("n") ?? "0");
      res.statusCode = 302;
      res.setHeader("location", `/hop?n=${n + 1}`);
      res.end();
    });

    try {
      const transport = new HttpTransport({ errorParser: parseSandboxV2Error, maxRetries: 0 });
      await expect(
        transport.request({ method: "GET", url: `${server.url}/hop?n=0` }),
      ).rejects.toThrow(TransportError);
      expect(server.requests.length).toBe(6); // initial + 5 redirects -> 6th response triggers limit
    } finally {
      await server.close();
    }
  });

  it("rejects non-http(s) redirect schemes", async () => {
    const server = await startMockServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "file:///etc/passwd");
      res.end();
    });

    try {
      const transport = new HttpTransport({ errorParser: parseSandboxV2Error, maxRetries: 0 });
      await expect(
        transport.request({ method: "GET", url: `${server.url}/redirect` }),
      ).rejects.toThrow(/Unsupported redirect scheme/);
    } finally {
      await server.close();
    }
  });

  it("retries GET up to 3 attempts on transport failures and emits telemetry", async () => {
    let attempts = 0;
    const events: TelemetryEvent[] = [];
    const server = await startMockServer((_req, res) => {
      attempts += 1;
      if (attempts < 3) {
        res.socket?.destroy();
        return;
      }
      sendJson(res, 200, { ok: true, attempts });
    });

    try {
      const transport = new HttpTransport({
        errorParser: parseSandboxV2Error,
        maxRetries: 2,
        sleep: async () => {},
        onTelemetry: (e) => events.push(e),
      });
      const resp = await transport.request({ method: "GET", url: `${server.url}/flaky` });
      expect(resp.status).toBe(200);
      expect(attempts).toBe(3);
      expect(events.filter((e) => e.type === "request_retry")).toHaveLength(2);
      expect(events.some((e) => e.type === "request_end" && e.statusCode === 200)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("never retries DELETE on read timeout", async () => {
    let attempts = 0;
    const server = await startMockServer((_req, res) => {
      attempts += 1;
      // Hold response open past timeoutMs to trigger read timeout
      setTimeout(() => {
        if (!res.writableEnded) {
          sendJson(res, 200, { ok: true });
        }
      }, 400);
    });

    try {
      const transport = new HttpTransport({
        errorParser: parseSandboxV2Error,
        timeoutMs: 80,
        maxRetries: 2,
        sleep: async () => {},
      });
      await expect(
        transport.request({ method: "DELETE", url: `${server.url}/sandboxes/sb-1` }),
      ).rejects.toThrow(TransportError);
      expect(attempts).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("retries POST with Idempotency-Key on connect error and sends Idempotency-Key header", async () => {
    let calls = 0;
    let observedKey: string | null = null;
    const transport = new HttpTransport({
      errorParser: parseSandboxV2Error,
      maxRetries: 2,
      sleep: async () => {},
      fetch: async (_input, init) => {
        calls += 1;
        const headers = new Headers(init?.headers);
        observedKey = headers.get("Idempotency-Key");
        if (calls === 1) {
          const err = new Error("connect ECONNREFUSED 127.0.0.1:9") as Error & { code: string };
          err.code = "ECONNREFUSED";
          throw err;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      },
    });

    const resp = await transport.request({
      method: "POST",
      url: "https://console.gmicloud.ai/api/v2/sandboxes",
      json: { template_id: "tpl-1" },
      idempotencyKey: "idem-123",
    });

    expect(resp.status).toBe(201);
    expect(calls).toBe(2);
    expect(observedKey).toBe("idem-123");
  });

  it("never retries HTTP 501 NotSupportedError even if retryOnHttpStatus returns true", async () => {
    let attempts = 0;
    const server = await startMockServer((_req, res) => {
      attempts += 1;
      sendJson(res, 501, { code: "not_supported_by_runtime", message: "container only" });
    });

    try {
      const transport = new HttpTransport({
        errorParser: parseSandboxV2Error,
        maxRetries: 2,
        sleep: async () => {},
        retryOnHttpStatus: () => true,
      });
      await expect(
        transport.request({ method: "GET", url: `${server.url}/builds` }),
      ).rejects.toThrow(NotSupportedError);
      expect(attempts).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("respects caller AbortSignal without retrying", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    let calls = 0;
    const transport = new HttpTransport({
      errorParser: parseSandboxV2Error,
      maxRetries: 2,
      fetch: async (_input, init) => {
        calls += 1;
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        return new Response("ok");
      },
    });

    await expect(
      transport.request({
        method: "GET",
        url: "https://console.gmicloud.ai/api/v2/sandboxes",
        signal: controller.signal,
      }),
    ).rejects.toThrow(TransportError);
    expect(calls).toBe(1);
  });
});
