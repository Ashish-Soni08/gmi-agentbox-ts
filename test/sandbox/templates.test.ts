import { describe, expect, it } from "vitest";
import { SandboxClient, ValidationError } from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("SandboxClient — templates, builds, files, products, and quotas", () => {
  it("covers template CRUD, split file upload, builds, logs, products catalog, and quota usage", async () => {
    let buildStatus: "building" | "ready" = "building";

    const cpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/templates") {
        sendJson(res, 202, {
          request_id: "t1",
          data: { id: "tpl-1", build_id: "bld-1", status: "waiting" },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates/tpl-1") {
        if (buildStatus === "building") buildStatus = "ready";
        sendJson(res, 200, {
          request_id: "t2",
          data: {
            id: "tpl-1",
            name: "py312",
            idc_name: "us-west-1",
            latest_build_id: "bld-1",
            latest_build_status: buildStatus,
            resources: { cpu_count: 2, memory_mb: 2048 },
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates") {
        sendJson(res, 200, {
          request_id: "t3",
          items: [{ id: "tpl-1", name: "py312", latest_build_status: "ready" }],
          total: 1,
          page: 1,
          page_size: 20,
        });
        return;
      }
      if (req.method === "PATCH" && req.path === "/templates/tpl-1") {
        sendJson(res, 200, {
          request_id: "t4",
          data: { id: "tpl-1", name: "py312-v2", labels: { team: "ai" } },
        });
        return;
      }
      if (req.method === "DELETE" && req.path === "/templates/tpl-1") {
        sendJson(res, 202, { request_id: "t5", data: { id: "tpl-1", status: "deleting" } });
        return;
      }
      if (req.method === "POST" && req.path === "/templates/tpl-1/files") {
        sendJson(res, 201, {
          request_id: "f1",
          data: {
            id: "file-1",
            state: "pending",
            upload: { method: "PUT", url: "https://storage.example/upload", headers: { "x-amz-acl": "private" } },
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates/tpl-1/files/file-1") {
        sendJson(res, 200, {
          request_id: "f2",
          data: { id: "file-1", name: "context.tar.gz", state: "ready", size_bytes: 128 },
        });
        return;
      }
      if (req.method === "POST" && req.path === "/templates/tpl-1/builds/bld-1") {
        sendJson(res, 202, {
          request_id: "b1",
          data: {
            id: "bld-1",
            template_id: "tpl-1",
            status: "building",
            trigger: "initial_build",
            source_type: "dockerfile",
          },
        });
        return;
      }
      if (req.method === "POST" && req.path === "/templates/tpl-1/builds") {
        sendJson(res, 202, {
          request_id: "b2",
          data: { id: "bld-2", template_id: "tpl-1", status: "waiting", trigger: "rebuild" },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates/tpl-1/builds") {
        sendJson(res, 200, {
          request_id: "b3",
          items: [{ id: "bld-2", template_id: "tpl-1", status: "ready", artifact_state: "available" }],
          total: 1,
          page: 1,
          page_size: 20,
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates/tpl-1/builds/bld-2") {
        sendJson(res, 200, {
          request_id: "b4",
          data: { id: "bld-2", template_id: "tpl-1", status: "ready", artifact_state: "available" },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates/tpl-1/builds/bld-2/logs") {
        sendJson(res, 200, {
          request_id: "b5",
          data: {
            entries: [{ offset: 0, level: "info", message: "Step 1/2" }],
            next_offset: 1,
            has_more: false,
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/products") {
        sendJson(res, 200, {
          request_id: "p1",
          data: [
            {
              resource_type: "sandbox",
              product: "gmi.sandbox.small",
              name: "Small",
              status: "active",
              resources: { cpu_count: 2, memory_mb: 2048 },
            },
          ],
        });
        return;
      }
      if (req.method === "GET" && req.path === "/quota-usage") {
        sendJson(res, 200, {
          request_id: "q1",
          data: {
            org_id: "org-123",
            items: [
              { idc_name: "us-west-1", resource_type: "sandbox", quota_name: "instances", quota_value: "", quota: 20, source: "org", used: 2 },
              { idc_name: "us-west-1", resource_type: "sandbox", quota_name: "instance_type", quota_value: "gmi.sandbox.large", quota: 5, source: "config", used: 0 },
              { idc_name: "us-west-1", resource_type: "sandbox", quota_name: "vcpu", quota_value: "", quota: null, source: "none", used: 0 },
            ],
          },
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      const client = new SandboxClient({ apiKey: "cp-key", baseUrl: cpServer.url, sleep: async () => {} });

      // products.list requires idcName when no defaultIdcName is configured
      await expect(client.products.list()).rejects.toThrow(ValidationError);

      const products = await client.products.list({ idcName: "us-west-1" });
      expect(products).toHaveLength(1);
      expect(products[0]?.product).toBe("gmi.sandbox.small");

      const quotas = await client.quotas.get();
      expect(quotas.orgId).toBe("org-123");
      expect(quotas.items).toHaveLength(3);
      expect(quotas.items[0]?.used).toBe(2);
      expect(quotas.items[0]?.quotaValue).toBe("");
      expect(quotas.items[1]?.quotaValue).toBe("gmi.sandbox.large");
      expect(quotas.items[1]?.quota).toBe(5);
      expect(quotas.items[2]?.quota).toBeUndefined();

      // Template CRUD + split upload + builds + logs
      const created = await client.templates.create({
        name: "py312",
        resources: { type: "preset", product: "gmi.sandbox.small" },
        idempotencyKey: "tpl-idem-1",
      });
      expect(created.buildId).toBe("bld-1");

      const upload = await client.templates.files.initUpload(created.id, {
        name: "context.tar.gz",
        sha256: "abc123",
        sizeBytes: 128,
      });
      expect(upload.upload.method).toBe("PUT");

      const fileReady = await client.templates.files.waitUntilReady(created.id, upload.id, {
        pollIntervalMs: 1,
      });
      expect(fileReady.state).toBe("ready");

      const started = await client.templates.builds.start(created.id, created.buildId!, {
        source: { type: "dockerfile", dockerfile: "FROM python:3.12" },
        fileContext: { fileId: upload.id, destination: "/tmp/ctx" },
      });
      expect(started.status).toBe("building");

      const tpl = await client.templates.get(created.id);
      await tpl.waitUntilReady({ pollIntervalMs: 1 });
      expect(tpl.latestBuildStatus).toBe("ready");

      const rebuild = await client.templates.builds.create(tpl.id, {
        source: { type: "image", image: "python:3.12-slim" },
      });
      expect(rebuild.id).toBe("bld-2");

      const builds = await tpl.builds();
      expect(builds.items).toHaveLength(1);

      const logs = await tpl.buildLogs("bld-2", { offset: 0, limit: 50, level: "info" });
      expect(logs.entries[0]?.message).toBe("Step 1/2");

      await tpl.update({ name: "py312-v2", labels: { team: "ai" } });
      expect(tpl.name).toBe("py312-v2");

      const list = await client.templates.list({ name: "py312-v2" });
      expect(list.items).toHaveLength(1);

      await tpl.delete();
    } finally {
      await cpServer.close();
    }
  });
});
