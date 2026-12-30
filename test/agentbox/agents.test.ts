import { describe, expect, it } from "vitest";
import { AgentBoxClient, GoneError, NotSupportedError } from "../../src/agentbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("AgentBoxClient — catalog, agents, generatedApiKey preservation, and builds", () => {
  it("handles eligibility (dataCenters & data_centers), IDCs, products, agent CRUD, generatedApiKey persistence, and build logs 410", async () => {
    let eligSnake = false;
    let agentTitle = "My Agent";

    const server = await startMockServer((req, res) => {
      if (req.headers["authorization"] !== "Bearer ab-key") {
        sendJson(res, 401, { error: "unauthorized", message: "missing key" });
        return;
      }

      if (req.method === "GET" && req.path === "/eligibility") {
        if (!eligSnake) {
          eligSnake = true;
          sendJson(res, 200, { eligible: true, dataCenters: ["us-west-1", "us-east-1"] });
        } else {
          sendJson(res, 200, { eligible: true, data_centers: ["eu-central-1"] });
        }
        return;
      }

      if (req.method === "GET" && req.path === "/idcs") {
        sendJson(res, 200, {
          idcs: [
            { idcId: "idc-1", name: "US West" },
            { idc_id: "idc-2", name: "US East" },
          ],
        });
        return;
      }

      if (req.method === "GET" && req.path === "/products") {
        sendJson(res, 200, {
          products: [
            { instanceType: "gmi.sandbox.small", price: 0.05 },
            { instance_type: "gmi.sandbox.medium", price: 0.1 },
          ],
        });
        return;
      }

      if (req.method === "POST" && req.path === "/deployments") {
        const body = req.json as Record<string, unknown>;
        expect(body["deployment_type"]).toBe("gmi-ce");
        sendJson(res, 201, {
          id: "ag-1",
          slug: "my-agent",
          title: agentTitle,
          idc: "idc-1",
          image_url: "python:3.12-slim",
          runtime: "sandbox",
          generated_api_key: "maas-secret-once",
          upstream_template_missing: false,
          revision: 1,
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments/my-agent") {
        // GET never returns generated_api_key
        sendJson(res, 200, {
          id: "ag-1",
          slug: "my-agent",
          title: agentTitle,
          idc: "idc-1",
          image_url: "python:3.12-slim",
          runtime: "sandbox",
          upstream_template_missing: false,
          revision: 2,
        });
        return;
      }

      if (req.method === "PATCH" && req.path === "/deployments/my-agent") {
        const body = req.json as { title?: string };
        if (body.title) agentTitle = body.title;
        // PATCH never returns generated_api_key
        sendJson(res, 200, {
          id: "ag-1",
          slug: "my-agent",
          title: agentTitle,
          idc: "idc-1",
          image_url: "python:3.12-slim",
          runtime: "sandbox",
          revision: 3,
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments") {
        sendJson(res, 200, {
          items: [{ id: "ag-1", slug: "my-agent", title: agentTitle, upstream_template_missing: true }],
          total: 1,
          page: 1,
          page_size: 20,
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments/my-agent/builds") {
        sendJson(res, 200, {
          builds: [
            {
              id: "bld-1",
              template_id: "tpl-1",
              status: "ready",
              trigger: "initial_build",
              source_type: "image",
              artifact_state: "available",
              created_at: "2026-12-29T00:00:00Z",
            },
          ],
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments/my-agent/builds/bld-1") {
        sendJson(res, 200, {
          id: "bld-1",
          template_id: "tpl-1",
          status: "ready",
          trigger: "initial_build",
          source_type: "image",
          artifact_state: "available",
          created_at: "2026-12-29T00:00:00Z",
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments/my-agent/builds/bld-1/logs") {
        if (req.query.get("offset") === "99") {
          sendJson(res, 410, { error: "build_logs_expired", message: "logs reclaimed" });
          return;
        }
        sendJson(res, 200, {
          entries: [{ offset: 0, level: "info", message: "building..." }],
          next_offset: 1,
          has_more: false,
        });
        return;
      }

      if (req.method === "GET" && req.path === "/deployments/container-agent/builds") {
        sendJson(res, 501, { error: "not_supported_by_runtime", message: "sandbox only" });
        return;
      }

      if (req.method === "DELETE" && req.path === "/deployments/my-agent") {
        res.statusCode = 204;
        res.end();
        return;
      }

      sendJson(res, 404, { error: "not_found", message: "not found" });
    });

    try {
      const client = new AgentBoxClient({ apiKey: "ab-key", baseUrl: server.url });
      expect(client.health()).toEqual({ status: "ok", baseUrl: server.url, authenticated: true });

      const e1 = await client.eligibility();
      expect(e1.eligible).toBe(true);
      expect(e1.dataCenters).toEqual(["us-west-1", "us-east-1"]);

      const e2 = await client.eligibility();
      expect(e2.dataCenters).toEqual(["eu-central-1"]);

      const idcs = await client.idcs.list({ runtime: "sandbox" });
      expect(idcs.map((i) => i.idcId)).toEqual(["idc-1", "idc-2"]);

      const products = await client.products.list({ idcName: "idc-1", runtime: "sandbox" });
      expect(products.map((p) => [p.instanceType, p.price])).toEqual([
        ["gmi.sandbox.small", 0.05],
        ["gmi.sandbox.medium", 0.1],
      ]);

      const agent = await client.agents.create({
        title: "My Agent",
        imageUrl: "python:3.12-slim",
        runtime: "sandbox",
        idc: "idc-1",
        instanceType: "gmi.sandbox.small",
      });
      expect(agent.generatedApiKey).toBe("maas-secret-once");
      expect(agent.launchable).toBe(true);

      // refresh() and update() MUST preserve one-time generatedApiKey
      await agent.refresh();
      expect(agent.generatedApiKey).toBe("maas-secret-once");
      expect(agent.data.revision).toBe(2);

      await agent.update({ title: "Updated Agent" });
      expect(agent.title).toBe("Updated Agent");
      expect(agent.generatedApiKey).toBe("maas-secret-once");

      const page = await client.agents.list({ page: 1, pageSize: 10 });
      expect(page.items[0]?.launchable).toBe(false);

      const builds = await agent.listBuilds();
      expect(builds).toHaveLength(1);
      const b = await agent.getBuild("bld-1");
      expect(b.status).toBe("ready");

      const logs = await agent.buildLogs("bld-1");
      expect(logs.entries[0]?.message).toBe("building...");
      await expect(agent.buildLogs("bld-1", { offset: 99 })).rejects.toThrow(GoneError);

      await expect(client.agents.listBuilds("container-agent")).rejects.toThrow(NotSupportedError);

      await agent.delete();
    } finally {
      await server.close();
    }
  });
});
