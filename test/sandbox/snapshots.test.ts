import { describe, expect, it } from "vitest";
import { SandboxClient, TerminalStateError } from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("SandboxClient — snapshots", () => {
  it("creates, polls to ready, updates, lists, deletes, and launches a sandbox from snapshot", async () => {
    let snapStatus = "creating";
    let snapName = "base-snap";

    const cpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/snapshots") {
        sendJson(res, 201, {
          request_id: "r1",
          data: {
            snapshot_id: "snap-1",
            name: snapName,
            status: "creating",
            source_sandbox_id: "sb-1",
            metadata: { tag: "v1" },
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/snapshots/snap-1") {
        if (snapStatus === "creating") snapStatus = "ready";
        sendJson(res, 200, {
          request_id: "r2",
          data: {
            snapshot_id: "snap-1",
            name: snapName,
            status: snapStatus,
            source_sandbox_id: "sb-1",
            metadata: { tag: "v1" },
          },
        });
        return;
      }
      if (req.method === "PATCH" && req.path === "/snapshots/snap-1") {
        const body = req.json as { name?: string };
        if (body.name !== undefined) snapName = body.name;
        sendJson(res, 200, {
          request_id: "r3",
          data: { snapshot_id: "snap-1", name: snapName, status: "ready" },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/snapshots") {
        sendJson(res, 200, {
          request_id: "r4",
          items: [{ snapshot_id: "snap-1", name: snapName, status: "ready" }],
          total: 1,
          page: 1,
          page_size: 20,
        });
        return;
      }
      if (req.method === "DELETE" && req.path === "/snapshots/snap-1") {
        sendJson(res, 202, { request_id: "r5", data: { snapshot_id: "snap-1", status: "deleting" } });
        return;
      }
      if (req.method === "POST" && req.path === "/sandboxes") {
        const body = req.json as Record<string, unknown>;
        expect(body["snapshot_id"]).toBe("snap-1");
        expect(body["template_id"]).toBeUndefined();
        sendJson(res, 201, {
          request_id: "r6",
          data: {
            id: "sb-from-snap",
            sandbox_key: "k-snap",
            snapshot_id: "snap-1",
            domain: "sandbox.gmi.local",
            sandbox_access_token: "dp-tok",
            state: "running",
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/snapshots/snap-bad") {
        sendJson(res, 200, {
          request_id: "r7",
          data: {
            snapshot_id: "snap-bad",
            name: "broken",
            status: "error",
            status_reason: "disk corrupted",
          },
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({ apiKey: "cp-key", baseUrl: cpServer.url, sleep: async () => {} });
      const snap = await client.snapshots.create({
        sandboxId: "sb-1",
        name: "base-snap",
        metadata: { tag: "v1" },
        idempotencyKey: "snap-idem-1",
      });
      expect(snap.status).toBe("creating");

      await snap.waitUntilReady({ pollIntervalMs: 1 });
      expect(snap.status).toBe("ready");

      await snap.update({ name: "renamed-snap" });
      expect(snap.name).toBe("renamed-snap");

      const page = await client.snapshots.list({ sourceSandboxId: "sb-1", status: "ready" });
      expect(page.items).toHaveLength(1);

      const sb = await client.sandboxes.create({ snapshotId: snap.id });
      expect(sb.id).toBe("sb-from-snap");

      await snap.delete();
      expect(snap.status).toBe("deleting");

      // Fast-fail on error state
      const bad = await client.snapshots.get("snap-bad");
      await expect(bad.waitUntilReady({ pollIntervalMs: 1 })).rejects.toThrow(TerminalStateError);
    } finally {
      await cpServer.close();
    }
  });
});
