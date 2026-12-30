import { describe, expect, it } from "vitest";
import {
  ConnectedSandbox,
  NotFoundError,
  ProtocolError,
  Sandbox,
  SandboxClient,
  TerminalStateError,
  TransportError,
  ValidationError,
  openSandbox,
  withSandbox,
} from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("SandboxClient — sandboxes & two-plane auth separation", () => {
  it("enforces strict CP (Bearer) vs DP (X-Access-Token) credential separation across create, exec, connect, and lifecycle", async () => {
    let currentState = "provisioning";
    let metadata: Record<string, string> = { env: "test" };

    const dpServer = await startMockServer((req, res) => {
      // Data plane MUST receive X-Access-Token and MUST NEVER receive Authorization: Bearer
      if (req.headers["authorization"]) {
        sendJson(res, 500, { code: "Auth.Leak", message: "Bearer leaked to data plane" });
        return;
      }
      if (req.headers["x-access-token"] !== "dp-token-secret") {
        sendJson(res, 401, { code: "Auth.Unauthorized", message: "Missing data-plane token" });
        return;
      }
      if (req.method === "POST" && req.path === "/executions") {
        sendJson(res, 200, {
          request_id: "dp-req-1",
          execution_id: "exec-1",
          sandbox_id: "sb-1",
          status: "succeeded",
          exit_code: 0,
          stdout: "hello\n",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    const cpServer = await startMockServer((req, res) => {
      // Control plane MUST receive Authorization: Bearer and MUST NEVER receive X-Access-Token
      if (req.headers["x-access-token"]) {
        sendJson(res, 500, { code: "Auth.Leak", message: "DP token leaked to control plane" });
        return;
      }
      if (req.headers["authorization"] !== "Bearer cp-api-key") {
        sendJson(res, 401, { code: "Auth.Unauthorized", message: "Bad CP auth" });
        return;
      }

      if (req.method === "POST" && req.path === "/sandboxes") {
        sendJson(res, 201, {
          request_id: "cp-req-1",
          data: {
            id: "sb-1",
            sandbox_key: "sbkey1",
            template_id: "tpl-py",
            domain: "sandbox.gmi.local",
            sandbox_access_token: "dp-token-secret",
            traffic_access_token: "traffic-tok",
            state: "provisioning",
            metadata,
          },
        });
        return;
      }

      if (req.method === "GET" && req.path === "/sandboxes/sb-1") {
        if (currentState === "provisioning") {
          currentState = "running";
        } else if (currentState === "pausing") {
          currentState = "paused";
        } else if (currentState === "resuming") {
          currentState = "running";
        }
        sendJson(res, 200, {
          request_id: "cp-req-get",
          data: {
            id: "sb-1",
            sandbox_key: "sbkey1",
            template_id: "tpl-py",
            state: currentState,
            metadata,
          },
        });
        return;
      }

      if (req.method === "PATCH" && req.path === "/sandboxes/sb-1") {
        const body = req.json as { metadata: Record<string, string> };
        metadata = body.metadata;
        sendJson(res, 200, {
          request_id: "cp-req-patch",
          data: { id: "sb-1", state: currentState, metadata },
        });
        return;
      }

      if (req.method === "POST" && req.path === "/sandboxes/sb-1/pause") {
        currentState = "pausing";
        sendJson(res, 202, { request_id: "cp-pause", data: { id: "sb-1", state: "pausing" } });
        return;
      }

      if (req.method === "POST" && req.path === "/sandboxes/sb-1/resume") {
        currentState = "resuming";
        sendJson(res, 202, { request_id: "cp-resume", data: { id: "sb-1", state: "resuming" } });
        return;
      }

      if (req.method === "POST" && req.path === "/sandboxes/sb-1/connect") {
        sendJson(res, 200, {
          request_id: "cp-connect",
          data: {
            id: "sb-1",
            sandbox_key: "sbkey1",
            template_id: "tpl-py",
            domain: "sandbox.gmi.local",
            sandbox_access_token: "dp-token-secret",
            traffic_access_token: "",
            state: "running",
            end_at: "2026-12-30T00:00:00Z",
          },
        });
        return;
      }

      if (req.method === "POST" && req.path === "/sandboxes/sb-1/timeout") {
        sendJson(res, 200, {
          request_id: "cp-timeout",
          data: {
            id: "sb-1",
            old_end_at: "2026-12-30T00:00:00Z",
            new_end_at: "2026-12-30T01:00:00Z",
          },
        });
        return;
      }

      if (req.method === "POST" && req.path === "/sandboxes/sb-1/actions") {
        sendJson(res, 200, {
          request_id: "cp-egress",
          data: {
            state: "running",
            applied: "immediate",
            last_mutation: { action: "update_egress_policy", status: "succeeded" },
          },
        });
        return;
      }

      if (req.method === "GET" && req.path === "/sandboxes") {
        sendJson(res, 200, {
          request_id: "cp-list",
          items: [{ id: "sb-1", state: currentState, metadata }],
          total: 1,
          page: 1,
          page_size: 20,
        });
        return;
      }

      if (req.method === "DELETE" && req.path === "/sandboxes/sb-1") {
        currentState = "deleted";
        sendJson(res, 200, { request_id: "cp-del", data: { id: "sb-1", state: "deleted" } });
        return;
      }

      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({
        apiKey: "cp-api-key",
        baseUrl: cpServer.url,
        sleep: async () => {},
        dataPlaneUrlBuilder: () => dpServer.url,
      });

      // Create returns ConnectedSandbox
      const created = await client.sandboxes.create({
        templateId: "tpl-py",
        timeoutSeconds: 300,
        egress: { enabled: true, allowedHostnames: ["pypi.org"] },
        idempotencyKey: "create-key-1",
      });
      expect(created).toBeInstanceOf(ConnectedSandbox);
      expect(created.connection.trafficAccessToken).toBe("traffic-tok");
      expect(cpServer.requests[0]?.headers["idempotency-key"]).toBe("create-key-1");
      expect(cpServer.requests[0]?.json).toMatchObject({
        template_id: "tpl-py",
        timeout: 300,
        egress_control: true,
        egress: { allowed_hostnames: ["pypi.org"], allowed_cidrs: [] },
      });

      await created.waitUntilRunning({ pollIntervalMs: 1 });
      expect(created.state).toBe("running");

      // updateMetadata preserves connection on ConnectedSandbox
      await created.updateMetadata({ team: "sdk" });
      expect(created.metadata).toEqual({ team: "sdk" });
      expect(created.connection.accessToken).toBe("dp-token-secret");

      // Data-plane exec works without leaking Bearer token
      const exec = await created.commands.run({ command: "echo hello", wait: true });
      expect(exec.status).toBe("succeeded");
      expect(exec.stdout).toBe("hello\n");

      // get() returns plain Sandbox (NOT ConnectedSandbox)
      const plain = await client.sandboxes.get("sb-1");
      expect(plain).toBeInstanceOf(Sandbox);
      expect(plain).not.toBeInstanceOf(ConnectedSandbox);

      // Pause -> waitUntilPaused -> resume -> waitUntilRunning -> connect
      await plain.pause();
      await plain.waitUntilPaused({ pollIntervalMs: 1 });
      expect(plain.state).toBe("paused");
      await plain.resume({ timeoutSeconds: 600 });
      await plain.waitUntilRunning({ pollIntervalMs: 1 });
      const reconnected = await plain.connect({ timeoutSeconds: 600 });
      expect(reconnected).toBeInstanceOf(ConnectedSandbox);

      // Timeout & egress update
      const timeoutRes = await reconnected.setTimeout(900);
      expect(timeoutRes.newEndAt).toBe("2026-12-30T01:00:00Z");

      const egressRes = await reconnected.updateEgressPolicy({
        allowedHostnames: ["api.github.com"],
        allowedCidrs: ["10.0.0.0/8"],
      });
      expect(egressRes.applied).toBe("immediate");

      // List with metadata filter + reject unsupported state="deleting"
      const listed = await client.sandboxes.list({ metadata: { team: "sdk" }, state: "running" });
      expect(listed.items).toHaveLength(1);
      await expect(client.sandboxes.list({ state: "deleting" })).rejects.toThrow(ValidationError);

      await reconnected.delete();
      expect(reconnected.state).toBe("deleted");
    } finally {
      await Promise.all([cpServer.close(), dpServer.close()]);
    }
  });

  it("withSandbox cleans up on normal return, on throw (preserving primary error), and ignores 404 on cleanup", async () => {
    let deleteMode: "ok" | "404" | "500" = "ok";
    let deleteCalls = 0;

    const cpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/sandboxes") {
        sendJson(res, 201, {
          request_id: "r1",
          data: {
            id: "sb-clean",
            sandbox_key: "k1",
            domain: "sandbox.gmi.local",
            sandbox_access_token: "dp-tok",
            state: "running",
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/sandboxes/sb-clean") {
        sendJson(res, 200, { request_id: "r2", data: { id: "sb-clean", state: "running" } });
        return;
      }
      if (req.method === "DELETE" && req.path === "/sandboxes/sb-clean") {
        deleteCalls += 1;
        if (deleteMode === "404") {
          sendJson(res, 404, { code: "Resource.NotFound", message: "already gone" });
          return;
        }
        if (deleteMode === "500") {
          sendJson(res, 500, { code: "System.Internal", message: "cleanup boom" });
          return;
        }
        sendJson(res, 200, { request_id: "r3", data: { id: "sb-clean", state: "deleted" } });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({
        apiKey: "cp-key",
        baseUrl: cpServer.url,
        sleep: async () => {},
        maxRetries: 0,
      });

      // 1. Normal return deletes sandbox
      const val = await withSandbox(client, { templateId: "tpl-1" }, async (sb) => {
        expect(sb.id).toBe("sb-clean");
        return 42;
      });
      expect(val).toBe(42);
      expect(deleteCalls).toBe(1);

      // 2. 404 on cleanup is ignored
      deleteMode = "404";
      const val2 = await withSandbox(client, { templateId: "tpl-1" }, async () => "ok");
      expect(val2).toBe("ok");
      expect(deleteCalls).toBe(2);

      // 3. Callback throw preserves primary error even if cleanup fails with 500
      deleteMode = "500";
      await expect(
        withSandbox(client, { templateId: "tpl-1" }, async () => {
          throw new Error("primary callback failure");
        }),
      ).rejects.toThrow("primary callback failure");
      expect(deleteCalls).toBe(3);

      // 4. openSandbox AsyncDisposable cleans up automatically and is idempotent
      deleteMode = "ok";
      {
        await using handle = await openSandbox(client, { templateId: "tpl-1" });
        expect(handle.sandbox.id).toBe("sb-clean");
        await handle.dispose();
      }
      expect(deleteCalls).toBe(4);
    } finally {
      await cpServer.close();
    }
  });

  it("waitUntilRunning throws TerminalStateError with deletion metadata when sandbox fails or is deleted", async () => {
    const cpServer = await startMockServer((req, res) => {
      if (req.method === "GET" && req.path === "/sandboxes/sb-dead") {
        sendJson(res, 200, {
          request_id: "r1",
          data: {
            id: "sb-dead",
            state: "deleted",
            deletion: { code: "Sandbox.Expired", initiator: "system", message: "TTL reached" },
          },
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({ apiKey: "cp-key", baseUrl: cpServer.url, sleep: async () => {} });
      const sb = await client.sandboxes.get("sb-dead");
      await expect(sb.waitUntilRunning({ pollIntervalMs: 1 })).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof TerminalStateError &&
          err.state === "deleted" &&
          err.deletion?.["code"] === "Sandbox.Expired"
        );
      });
    } finally {
      await cpServer.close();
    }
  });

  it("throws ProtocolError on empty server IDs / missing state, validates inputs, retries failed dispose, and honors pre-aborted polling", async () => {
    let deleteAttempts = 0;
    let getAttempts = 0;

    const cpServer = await startMockServer((req, res) => {
      if (req.method === "GET" && req.path === "/sandboxes/sb-bad-id") {
        sendJson(res, 200, { request_id: "r1", data: { id: "   ", state: "running" } });
        return;
      }
      if (req.method === "GET" && req.path === "/sandboxes/sb-no-state") {
        sendJson(res, 200, { request_id: "r2", data: { id: "sb-no-state" } });
        return;
      }
      if (req.method === "POST" && req.path === "/sandboxes") {
        sendJson(res, 201, {
          request_id: "r3",
          data: {
            id: "sb-disp",
            sandbox_key: "k1",
            domain: "sandbox.gmi.local",
            sandbox_access_token: "dp-tok",
            state: "running",
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/sandboxes/sb-disp") {
        getAttempts += 1;
        sendJson(res, 200, { request_id: "r4", data: { id: "sb-disp", state: "running" } });
        return;
      }
      if (req.method === "DELETE" && req.path === "/sandboxes/sb-disp") {
        deleteAttempts += 1;
        if (deleteAttempts === 1) {
          sendJson(res, 500, { code: "System.Temporary", message: "try again" });
          return;
        }
        sendJson(res, 200, { request_id: "r5", data: { id: "sb-disp", state: "deleted" } });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({
        apiKey: "cp-key",
        baseUrl: cpServer.url,
        sleep: async () => {},
        maxRetries: 0,
      });

      // P1-2: Malformed wire payloads throw ProtocolError, NOT ValidationError
      await expect(client.sandboxes.get("sb-bad-id")).rejects.toThrow(ProtocolError);
      await expect(client.sandboxes.get("sb-no-state")).rejects.toThrow(ProtocolError);

      // P2-4: Whitespace templateId and NaN/float/negative timeoutSeconds throw ValidationError
      await expect(client.sandboxes.create({ templateId: "   " })).rejects.toThrow(ValidationError);
      await expect(client.sandboxes.setTimeout("sb-disp", Number.NaN)).rejects.toThrow(ValidationError);
      await expect(client.sandboxes.setTimeout("sb-disp", 12.5)).rejects.toThrow(ValidationError);
      await expect(client.sandboxes.setTimeout("sb-disp", -1)).rejects.toThrow(ValidationError);

      // P1-10 & P2-1: client.sandboxes.open() retries dispose() after transient failure
      const handle = await client.sandboxes.open({ templateId: "tpl-1" });
      await expect(handle.dispose()).rejects.toThrow();
      expect(deleteAttempts).toBe(1);
      // Retry succeeds and subsequent concurrent calls are idempotent
      await Promise.all([handle.dispose(), handle.dispose()]);
      expect(deleteAttempts).toBe(2);

      // P2-5: Pre-aborted signal in pollUntil makes 0 wasted HTTP requests
      const beforeGets = getAttempts;
      const aborted = new AbortController();
      aborted.abort(new Error("already aborted"));
      await expect(handle.sandbox.waitUntilRunning({ signal: aborted.signal })).rejects.toThrow(
        TransportError,
      );
      expect(getAttempts).toBe(beforeGets);
    } finally {
      await cpServer.close();
    }
  });

  it("defaults state on create (provisioning) and connect (running) when server omits state", async () => {
    const cpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/sandboxes") {
        sendJson(res, 201, {
          request_id: "r-create",
          data: {
            id: "sb-nostate",
            sandbox_key: "k-nostate",
            template_id: "tpl-1",
            domain: "us-central-iowa16.gmicloud.ai",
            sandbox_access_token: "dp-tok",
            traffic_access_token: "tr-tok",
          },
        });
        return;
      }
      if (req.method === "POST" && req.path === "/sandboxes/sb-nostate/connect") {
        sendJson(res, 200, {
          request_id: "r-connect",
          data: {
            id: "sb-nostate",
            sandbox_key: "k-nostate",
            template_id: "tpl-1",
            domain: "us-central-iowa16.gmicloud.ai",
            sandbox_access_token: "dp-tok-2",
            traffic_access_token: "tr-tok-2",
            end_at: "2026-12-30T23:47:05Z",
          },
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({ apiKey: "cp-key", baseUrl: cpServer.url });
      const created = await client.sandboxes.create({ templateId: "tpl-1" });
      expect(created.state).toBe("provisioning");

      const connected = await client.sandboxes.connect("sb-nostate", { timeoutSeconds: 60 });
      expect(connected.state).toBe("running");
      expect(connected.data.endAt).toBe("2026-12-30T23:47:05Z");
    } finally {
      await cpServer.close();
    }
  });
});
