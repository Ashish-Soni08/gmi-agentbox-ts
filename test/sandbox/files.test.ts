import { describe, expect, it } from "vitest";
import { SandboxClient, ValidationError } from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("SandboxFiles (upload, download, Range 206 vs 200)", () => {
  it("uploads multipart file and handles 206 Partial Content vs 200 OK fallback on Range downloads", async () => {
    const fullBytes = new TextEncoder().encode("0123456789abcdef");

    const dpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/files") {
        expect(req.headers["content-type"]).toMatch(/^multipart\/form-data/);
        expect(req.bodyText).toContain('name="file"');
        expect(req.bodyText).toContain("hello world");
        sendJson(res, 200, [
          { path: req.query.get("path") ?? "/workspace/a.txt", name: "a.txt", type: "file" },
        ]);
        return;
      }

      if (req.method === "GET" && req.path === "/files") {
        const target = req.query.get("path");
        const range = req.headers["range"];
        if (target === "/workspace/partial.bin" && range === "bytes=0-3") {
          res.statusCode = 206;
          res.setHeader("content-type", "application/octet-stream");
          res.setHeader("accept-ranges", "bytes");
          res.setHeader("content-range", "bytes 0-3/16");
          res.setHeader("content-disposition", 'attachment; filename="custom.bin"');
          res.end(fullBytes.slice(0, 4));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "text/plain");
        res.setHeader("accept-ranges", "none");
        res.end(fullBytes);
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
          sandbox_access_token: "dp-tok",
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

      const uploaded = await sb.files.write("/workspace/a.txt", "hello world", {
        username: "dev",
      });
      expect(uploaded).toEqual([{ path: "/workspace/a.txt", name: "a.txt", type: "file" }]);

      // 206 Partial Content
      const partial = await sb.files.download("/workspace/partial.bin", { range: "bytes=0-3" });
      expect(partial.status).toBe(206);
      expect(partial.isPartial).toBe(true);
      expect(partial.acceptRanges).toBe("bytes");
      expect(partial.contentRange).toBe("bytes 0-3/16");
      expect(partial.filename).toBe("custom.bin");
      expect(new TextDecoder().decode(partial.content)).toBe("0123");

      // 200 OK fallback when server ignores Range
      const full = await sb.files.download("/workspace/no-range.bin", { range: "bytes=0-3" });
      expect(full.status).toBe(200);
      expect(full.isPartial).toBe(false);
      expect(full.acceptRanges).toBe("none");
      expect(full.filename).toBe("no-range.bin");
      expect(new TextDecoder().decode(full.content)).toBe("0123456789abcdef");

      // readText convenience
      const text = await sb.files.readText("/workspace/no-range.bin");
      expect(text).toBe("0123456789abcdef");

      // Invalid paths rejected client-side before sending any request
      const before = dpServer.requests.length;
      await expect(sb.files.read("relative/path.txt")).rejects.toThrow(ValidationError);
      await expect(sb.files.write("/workspace/../escape", "x")).rejects.toThrow(ValidationError);
      expect(dpServer.requests.length).toBe(before);
    } finally {
      await Promise.all([cpServer.close(), dpServer.close()]);
    }
  });
});
