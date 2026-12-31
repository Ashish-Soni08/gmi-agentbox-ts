import { describe, expect, it } from "vitest";
import {
  AgentBoxClient,
  NotFoundError,
  ProtocolError,
  TerminalStateError,
  TransportError,
  ValidationError,
  decodeAgentBoxShellMessage,
  openAgentBoxSandbox,
  withAgentBoxSandbox,
  type StreamEvent,
} from "../../src/agentbox.js";
import type { WebSocketLike } from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("AgentBoxClient — sandboxes, exec, files, SSE stream, snapshots, and shell", () => {
  it("runs full AgentBox v1 sandbox lifecycle including SSE stream, snapshots with agentSlug, and shell adapter", async () => {
    let taskStatus = "creating";
    let snapStatus = "creating";
    let snapDeleted = false;

    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/deployments/ag-slug/tasks") {
        sendJson(res, 201, { task_id: "task-1", container_id: "c-1", status: "creating" });
        return;
      }

      if (req.method === "GET" && req.path === "/tasks/task-1") {
        if (taskStatus === "creating") taskStatus = "running";
        sendJson(res, 200, {
          id: "task-1",
          task_status: taskStatus,
          deployment_id: "ag-1",
          deployment_slug: "ag-slug",
          idc_name: "idc-1",
          runtime: "sandbox",
          metadata: { run: "1" },
        });
        return;
      }

      if (req.method === "GET" && req.path === "/tasks") {
        expect(req.query.get("status")).toBe("running,paused");
        expect(req.query.get("metadata[run]")).toBe("1");
        sendJson(res, 200, {
          items: [{ id: "task-1", task_status: "running", deployment_slug: "ag-slug" }],
          total: 1,
          page: 1,
          page_size: 20,
        });
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/timeout") {
        sendJson(res, 200, {
          task_id: "task-1",
          expires_at: "2026-12-30T01:00:00Z",
          expiry_pinned: true,
        });
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/pause") {
        taskStatus = "pausing";
        sendJson(res, 202, { task_id: "task-1", state: "pausing" });
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/resume") {
        taskStatus = "resuming";
        sendJson(res, 202, { task_id: "task-1", state: "resuming", expiry_pinned: true });
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/executions") {
        const body = req.json as { wait: boolean };
        if (body.wait) {
          sendJson(res, 200, {
            execution_id: "ex-sync",
            status: "succeeded",
            exit_code: 0,
            stdout: "hi\n",
            stderr: "",
          });
        } else {
          sendJson(res, 202, { execution_id: "ex-async", status: "running", exit_code: null });
        }
        return;
      }

      if (req.method === "GET" && req.path === "/tasks/task-1/executions/ex-async") {
        sendJson(res, 200, { execution_id: "ex-async", status: "succeeded", exit_code: 0, stdout: "ok" });
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/executions/ex-async/cancel") {
        sendJson(res, 202, { execution_id: "ex-async", status: "cancelling" });
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/files") {
        sendJson(res, 200, [{ path: req.query.get("path"), name: "hello.txt" }]);
        return;
      }

      if (req.method === "GET" && req.path === "/tasks/task-1/files") {
        res.statusCode = 200;
        res.setHeader("content-disposition", 'attachment; filename="hello.txt"');
        res.end("file-bytes");
        return;
      }

      if (req.method === "GET" && req.path === "/tasks/task-1/stream") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream");
        res.write(": keepalive\n");
        res.write("event: status\n");
        res.write('data: {"status":"running"}\n\n');
        res.write("data: plain text\n\n");
        res.end();
        return;
      }

      if (req.method === "POST" && req.path === "/tasks/task-1/snapshots") {
        sendJson(res, 201, {
          snapshot: { id: "snap-v1", name: "checkpoint", status: "creating", deployment_id: "ag-1" },
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments/ag-slug/snapshots") {
        if (snapDeleted) {
          sendJson(res, 200, { snapshots: [] });
          return;
        }
        if (snapStatus === "creating") snapStatus = "ready";
        sendJson(res, 200, {
          snapshots: [{ id: "snap-v1", name: "checkpoint", status: snapStatus, vcpu: 2, ram_mb: 2048 }],
        });
        return;
      }

      if (req.method === "PATCH" && req.path === "/snapshots/snap-v1") {
        const body = req.json as { name: string };
        sendJson(res, 200, { snapshot: { id: "snap-v1", name: body.name, status: "ready" } });
        return;
      }

      if (req.method === "DELETE" && req.path === "/snapshots/snap-v1") {
        snapDeleted = true;
        sendJson(res, 202, { snapshot_id: "snap-v1", status: "deleting" });
        return;
      }

      if (req.method === "DELETE" && req.path === "/tasks/task-1") {
        res.statusCode = 204;
        res.end();
        return;
      }

      sendJson(res, 404, { error: "not_found", message: "not found" });
    });

    try {
      const client = new AgentBoxClient({
        apiKey: "ab-key",
        baseUrl: server.url,
        sleep: async () => {},
      });

      // Client-side validation guards
      await expect(
        client.sandboxes.launch("ag-slug", { idcName: "idc-1", timeoutSeconds: 30 }),
      ).rejects.toThrow(ValidationError);
      await expect(
        client.sandboxes.launch("ag-slug", { idcName: "idc-1", metadata: { source: "reserved" } }),
      ).rejects.toThrow(ValidationError);
      await expect(client.sandboxes.launch("ag-slug", {})).rejects.toThrow(ValidationError);

      // Launch with snapshotId allows omitting idcName
      const fromSnap = await client.sandboxes.launch("ag-slug", { snapshotId: "snap-existing" });
      expect(fromSnap.data.sourceSnapshotId).toBe("snap-existing");

      // Launch & waitUntilRunning
      const sb = await client.sandboxes.launch("ag-slug", {
        idcName: "idc-1",
        instanceType: "gmi.sandbox.small",
        timeoutSeconds: 180,
        metadata: { run: "1" },
      });
      await sb.waitUntilRunning({ pollIntervalMs: 1 });
      expect(sb.status).toBe("running");

      const list = await client.sandboxes.list({ status: ["running", "paused"], metadata: { run: "1" } });
      expect(list.items).toHaveLength(1);

      // Exec sync & async + cancel
      const syncExec = await sb.execute({ command: "echo hi", wait: true, waitTimeoutSeconds: 10 });
      expect(syncExec.accepted).toBe(false);
      expect(syncExec.stdout).toBe("hi\n");

      const asyncExec = await sb.execute({ command: "sleep 5", wait: false });
      expect(asyncExec.accepted).toBe(true);
      const polled = await sb.getExecution(asyncExec.id);
      expect(polled.status).toBe("succeeded");
      const cancelled = await sb.cancelExecution(asyncExec.id);
      expect(cancelled.accepted).toBe(true);

      // Files
      const uploaded = await sb.uploadFile({ path: "/tmp/hello.txt", content: "file-bytes" });
      expect(uploaded).toHaveLength(1);
      const dl = await sb.downloadFile("/tmp/hello.txt");
      expect(dl.filename).toBe("hello.txt");
      expect(new TextDecoder().decode(dl.content)).toBe("file-bytes");

      // SSE stream
      const streamEvents = [];
      for await (const evt of sb.stream()) {
        streamEvents.push(evt);
      }
      expect(streamEvents).toEqual([
        { event: "heartbeat", data: "keepalive", raw: ": keepalive" },
        { event: "status", data: { status: "running" }, raw: '{"status":"running"}' },
        { event: "message", data: "plain text", raw: "plain text" },
      ]);

      // Timeout, pause, resume
      const exp = await sb.setTimeout(300);
      expect(exp.expiryPinned).toBe(true);
      await sb.pause();
      await sb.resume({ timeoutSeconds: 300 });

      // Snapshot preserves agentSlug -> waitUntilReady works, rename works, delete -> refresh throws NotFoundError
      const snap = await sb.createSnapshot({ name: "checkpoint" });
      expect(snap.agentSlug).toBe("ag-slug");
      await snap.waitUntilReady({ pollIntervalMs: 1 });
      expect(snap.status).toBe("ready");
      await snap.rename("checkpoint-v2");
      expect(snap.name).toBe("checkpoint-v2");
      await snap.delete();
      await expect(snap.refresh()).rejects.toThrow(NotFoundError);

      // AgentBox JSON-frame WebSocket shell adapter
      expect(decodeAgentBoxShellMessage('{"type":"stdout","data":"ok\\r\\n"}')).toEqual({
        type: "stdout",
        data: "ok\r\n",
        message: undefined,
      });
      expect(decodeAgentBoxShellMessage("raw text")).toEqual({ type: "", data: "raw text" });

      const sent: string[] = [];
      const listeners = new Map<string, Set<(e: unknown) => void>>();
      class FakeWs implements WebSocketLike {
        binaryType = "blob";
        readyState = 1;
        constructor() {
          queueMicrotask(() => {
            for (const fn of listeners.get("open") ?? []) fn({});
          });
        }
        send(d: Uint8Array | ArrayBuffer | string): void {
          sent.push(String(d));
        }
        close(): void {}
        addEventListener(t: string, fn: (e: unknown) => void): void {
          let s = listeners.get(t);
          if (!s) {
            s = new Set();
            listeners.set(t, s);
          }
          s.add(fn);
        }
        removeEventListener(t: string, fn: (e: unknown) => void): void {
          listeners.get(t)?.delete(fn);
        }
      }
      const sh = await sb.shell({ WebSocket: FakeWs });
      sh.sendInput("pwd\n");
      sh.resize(100, 30);
      expect(sent).toEqual([
        JSON.stringify({ type: "stdin", data: "pwd\n" }),
        JSON.stringify({ type: "resize", cols: 100, rows: 30 }),
      ]);

      // withAgentBoxSandbox & openAgentBoxSandbox cleanup
      taskStatus = "running";
      const out = await withAgentBoxSandbox(
        client,
        "ag-slug",
        { idcName: "idc-1" },
        async (s) => s.id,
        { pollIntervalMs: 1 },
      );
      expect(out).toBe("task-1");

      {
        await using handle = await openAgentBoxSandbox(
          client,
          "ag-slug",
          { idcName: "idc-1" },
          { pollIntervalMs: 1 },
        );
        expect(handle.sandbox.id).toBe("task-1");
      }
    } finally {
      await server.close();
    }
  });

  it("waitUntilRunning fails fast with TerminalStateError on stopped/error status", async () => {
    const server = await startMockServer((_req, res) => {
      sendJson(res, 200, { id: "task-bad", task_status: "error", last_error: "OOMKilled" });
    });
    try {
      const client = new AgentBoxClient({ apiKey: "ab-key", baseUrl: server.url, sleep: async () => {} });
      const sb = await client.sandboxes.get("task-bad");
      await expect(sb.waitUntilRunning({ pollIntervalMs: 1 })).rejects.toSatisfy(
        (err: unknown) => err instanceof TerminalStateError && err.state === "error",
      );
    } finally {
      await server.close();
    }
  });

  it("handles launch payload { task_id, id: null }, throws ProtocolError on malformed wire fields, validates timeoutSeconds, and supports sandboxes.open()", async () => {
    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/deployments/ag-slug/tasks") {
        // Server returns task_id plus id: null — normalized id MUST NOT be overwritten
        sendJson(res, 201, { task_id: "task-preserved", id: null, status: "running" });
        return;
      }
      if (req.method === "GET" && req.path === "/tasks/task-preserved") {
        sendJson(res, 200, { id: "task-preserved", task_status: "running", deployment_slug: "ag-slug" });
        return;
      }
      if (req.method === "DELETE" && req.path === "/tasks/task-preserved") {
        res.statusCode = 204;
        res.end();
        return;
      }
      if (req.method === "GET" && req.path === "/tasks/task-bad-status") {
        sendJson(res, 200, { id: "task-bad-status" });
        return;
      }
      if (req.method === "GET" && req.path === "/deployments/bad-env") {
        sendJson(res, 200, { id: "ag-bad", slug: "bad-env", env: "not-an-array" });
        return;
      }
      if (req.method === "GET" && req.path === "/deployments/empty-id") {
        sendJson(res, 200, { id: "   ", slug: "empty-id" });
        return;
      }
      sendJson(res, 404, { error: "not_found", message: "not found" });
    });

    try {
      const client = new AgentBoxClient({ apiKey: "ab-key", baseUrl: server.url, sleep: async () => {} });

      // P1-2: { task_id, id: null } preserves task_id
      const launched = await client.sandboxes.launch("ag-slug", { idcName: "idc-1" });
      expect(launched.id).toBe("task-preserved");

      // P1-2: Malformed wire payloads throw ProtocolError (never ValidationError or silent defaults)
      await expect(client.sandboxes.get("task-bad-status")).rejects.toThrow(ProtocolError);
      await expect(client.agents.get("bad-env")).rejects.toThrow(ProtocolError);
      await expect(client.agents.get("empty-id")).rejects.toThrow(ProtocolError);

      // P2-4: Strict timeoutSeconds validation rejects NaN, float, negative, and < 60
      for (const badTimeout of [Number.NaN, 90.5, -10, 0, 59]) {
        await expect(
          client.sandboxes.launch("ag-slug", { idcName: "idc-1", timeoutSeconds: badTimeout }),
        ).rejects.toThrow(ValidationError);
        await expect(
          client.sandboxes.resume("task-preserved", { timeoutSeconds: badTimeout }),
        ).rejects.toThrow(ValidationError);
      }

      // P1-10: client.sandboxes.open() + delete() updates local status
      {
        await using handle = await client.sandboxes.open("ag-slug", { idcName: "idc-1" });
        expect(handle.sandbox.id).toBe("task-preserved");
      }
    } finally {
      await server.close();
    }
  });

  it("aborts AgentBoxSandbox.stream() against a real loopback HTTP SSE server without unhandled AbortError rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const server = await startMockServer((req, res) => {
      if (req.method === "GET" && req.path === "/tasks/task-sse") {
        sendJson(res, 200, { id: "task-sse", task_status: "running", deployment_slug: "ag-slug" });
        return;
      }
      if (req.method === "GET" && req.path === "/tasks/task-sse/stream") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream");
        res.write(": keepalive\n");
        res.write('event: status\ndata: {"status":"running"}\n\n');
        res.on("close", () => {
          if (!res.writableEnded) {
            res.end();
          }
        });
        return;
      }
      sendJson(res, 404, { error: "not_found", message: "not found" });
    });

    try {
      const client = new AgentBoxClient({ apiKey: "ab-key", baseUrl: server.url });
      const sb = await client.sandboxes.get("task-sse");

      // Case 1: abort from a timer while awaiting the next event on a live fetch() SSE stream
      {
        const controller = new AbortController();
        const received: StreamEvent[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        await expect(
          (async () => {
            for await (const evt of sb.stream({ signal: controller.signal })) {
              received.push(evt);
              if (received.length === 2) {
                timer = setTimeout(() => controller.abort(), 15);
              }
            }
          })(),
        ).rejects.toThrow(TransportError);
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        expect(received).toHaveLength(2);
      }

      // Case 2: abort immediately before breaking out of the stream loop
      {
        const controller = new AbortController();
        const received: StreamEvent[] = [];
        for await (const evt of sb.stream({ signal: controller.signal })) {
          received.push(evt);
          controller.abort();
          break;
        }
        expect(received).toHaveLength(1);
      }

      // Allow any microtasks/timers from Undici cancellation to settle
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await server.close();
    }
  });
});
