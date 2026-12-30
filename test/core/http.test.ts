import { describe, expect, it } from "vitest";
import {
  ApiError,
  HttpTransport,
  NotSupportedError,
  RequestCanceledError,
  TransportError,
  ValidationError,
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

  it("never retries DELETE or non-idempotent POST on post-write socket drop (UND_ERR_SOCKET)", async () => {
    let deleteHits = 0;
    let postHits = 0;
    const server = await startMockServer((req, res) => {
      if (req.method === "DELETE") deleteHits += 1;
      if (req.method === "POST") postHits += 1;
      res.socket?.destroy();
    });

    try {
      const transport = new HttpTransport({
        errorParser: parseSandboxV2Error,
        maxRetries: 2,
        sleep: async () => {},
      });

      await expect(
        transport.request({ method: "DELETE", url: `${server.url}/sandboxes/sb-1` }),
      ).rejects.toThrow(TransportError);
      expect(deleteHits).toBe(1);

      await expect(
        transport.request({
          method: "POST",
          url: `${server.url}/templates/tpl-1/builds`,
          json: { source: { type: "image", image: "alpine" } },
        }),
      ).rejects.toThrow(TransportError);
      expect(postHits).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("classifies UND_ERR_CONNECT_TIMEOUT as connect phase even when message contains timeout", async () => {
    let calls = 0;
    const transport = new HttpTransport({
      errorParser: parseSandboxV2Error,
      maxRetries: 2,
      sleep: async () => {},
      fetch: async () => {
        calls += 1;
        if (calls === 1) {
          const cause = Object.assign(new Error("Connect Timeout Error"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          });
          throw new TypeError("fetch failed (connect timeout)", { cause });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const resp = await transport.request({
      method: "DELETE",
      url: "https://console.gmicloud.ai/api/v2/sandboxes/sb-1",
    });
    expect(resp.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("never retries HTTP 431, 451, or 499 even when retryOnHttpStatus returns true", async () => {
    for (const status of [431, 451, 499]) {
      let attempts = 0;
      const events: TelemetryEvent[] = [];
      const server = await startMockServer((_req, res) => {
        attempts += 1;
        sendJson(res, status, { code: `Err.${status}`, message: "non-retryable" });
      });

      try {
        const transport = new HttpTransport({
          errorParser: parseSandboxV2Error,
          maxRetries: 2,
          sleep: async () => {},
          retryOnHttpStatus: () => true,
          onTelemetry: (e) => events.push(e),
        });
        const expectedErr = status === 499 ? RequestCanceledError : ApiError;
        await expect(
          transport.request({ method: "GET", url: `${server.url}/test` }),
        ).rejects.toThrow(expectedErr);
        expect(attempts).toBe(1);
        // No double emission of request_end + request_error on HTTP error
        expect(events.filter((e) => e.type === "request_end")).toHaveLength(0);
        expect(events.filter((e) => e.type === "request_error")).toHaveLength(1);
      } finally {
        await server.close();
      }
    }
  });

  it("throws ValidationError directly without retrying on CR/LF header or idempotencyKey injection", async () => {
    let fetchCalls = 0;
    const transport = new HttpTransport({
      errorParser: parseSandboxV2Error,
      maxRetries: 2,
      sleep: async () => {},
      fetch: async () => {
        fetchCalls += 1;
        return new Response("ok");
      },
    });

    await expect(
      transport.request({
        method: "POST",
        url: "https://console.gmicloud.ai/api/v2/sandboxes",
        idempotencyKey: "bad\r\nX-Injected: 1",
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      transport.request({
        method: "GET",
        url: "https://console.gmicloud.ai/api/v2/files",
        headers: { Range: "bytes=0-1\r\nEvil: 1" },
      }),
    ).rejects.toThrow(ValidationError);

    expect(fetchCalls).toBe(0);
  });

  it("never retries deterministic URL or MAX_REDIRECTS policy errors even with maxRetries > 0", async () => {
    const server = await startMockServer((req, res) => {
      const n = Number(req.query.get("n") ?? "0");
      res.statusCode = 302;
      res.setHeader("location", `/hop?n=${n + 1}`);
      res.end();
    });

    try {
      const transport = new HttpTransport({
        errorParser: parseSandboxV2Error,
        maxRetries: 2,
        sleep: async () => {},
      });
      await expect(
        transport.request({ method: "GET", url: `${server.url}/hop?n=0` }),
      ).rejects.toSatisfy((err: unknown) => err instanceof TransportError && err.phase === null);
      // Exactly 6 hops (initial + 5 redirects), NOT 18 across 3 retry attempts
      expect(server.requests.length).toBe(6);

      await expect(
        transport.request({ method: "GET", url: "ftp://example.com/resource" }),
      ).rejects.toSatisfy((err: unknown) => err instanceof TransportError && err.phase === null);
    } finally {
      await server.close();
    }
  });

  it("preserves path and existing query params when appending options.query and keeps empty metadata filters", async () => {
    const server = await startMockServer((req, res) => {
      sendJson(res, 200, { url: req.url });
    });

    try {
      const transport = new HttpTransport({ errorParser: parseSandboxV2Error });

      const r1 = await transport.request({
        method: "GET",
        url: `${server.url}/items`,
        query: { b: "2", "metadata[env]": "" },
      });
      expect(JSON.parse(new TextDecoder().decode(r1.body))).toEqual({
        url: "/items?b=2&metadata%5Benv%5D=",
      });

      const r2 = await transport.request({
        method: "GET",
        url: `${server.url}/items?a=1`,
        query: { b: "2" },
      });
      expect(JSON.parse(new TextDecoder().decode(r2.body))).toEqual({
        url: "/items?a=1&b=2",
      });
    } finally {
      await server.close();
    }
  });
});
