import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDockerignoreMatcher,
  createTemplateFromDockerfileDir,
  downloadFileToPath,
  packDirectoryToTarGz,
  rewriteDockerfileContextPaths,
  uploadFileFromPath,
  uploadTree,
} from "../../src/node.js";
import { SandboxClient, ValidationError } from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("gmi-agentbox/node filesystem & Dockerfile helpers", () => {
  it("matches .dockerignore root-only vs **/ rules and ! negation", () => {
    const ignore = createDockerignoreMatcher(`
# Ignore root logs and all node_modules
*.log
**/*.tmp
node_modules
!keep.log
`);

    expect(ignore("root.log")).toBe(true);
    expect(ignore("nested/sub.log")).toBe(false); // root-only *.log
    expect(ignore("keep.log")).toBe(false); // ! negation
    expect(ignore("a.tmp")).toBe(true);
    expect(ignore("deep/nested/b.tmp")).toBe(true); // **/*.tmp
    expect(ignore("node_modules/pkg/index.js")).toBe(true);
    expect(ignore("src/index.ts")).toBe(false);
  });

  it("rewrites Dockerfile COPY/ADD relative sources while preserving --from and URLs", () => {
    const input = [
      "FROM node:20-slim",
      "COPY package.json ./",
      "COPY --chown=node:node src/ /app/src/",
      "COPY --from=builder /dist /app/dist",
      "ADD https://example.com/tool.tgz /tmp/",
      "ADD ./scripts/run.sh /usr/local/bin/run.sh",
    ].join("\n");

    const out = rewriteDockerfileContextPaths(input, "/tmp/ctx");
    expect(out).toBe(
      [
        "FROM node:20-slim",
        "COPY /tmp/ctx/package.json ./",
        "COPY --chown=node:node /tmp/ctx/src /app/src/",
        "COPY --from=builder /dist /app/dist",
        "ADD https://example.com/tool.tgz /tmp/",
        "ADD /tmp/ctx/scripts/run.sh /usr/local/bin/run.sh",
      ].join("\n"),
    );
  });

  it("packs valid POSIX tar.gz, enforces unpacked size cap, and guards against escaping symlinks", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "gmi-tar-test-"));
    const rootDir = path.join(tmpBase, "project");
    const outsideFile = path.join(tmpBase, "secret.txt");

    try {
      await fs.mkdir(path.join(rootDir, "src"), { recursive: true });
      await fs.writeFile(path.join(rootDir, "src", "app.txt"), "hello tar");
      await fs.writeFile(outsideFile, "top-secret");
      await fs.symlink(outsideFile, path.join(rootDir, "escape-link"));

      // 1. Default policy ("error") rejects escaping symlink
      await expect(packDirectoryToTarGz(rootDir)).rejects.toThrow(ValidationError);

      // 2. "skip" policy skips escaping symlink and produces a real extractable .tar.gz
      const packed = await packDirectoryToTarGz(rootDir, { escapingSymlinks: "skip" });
      expect(packed.skippedSymlinks).toEqual(["escape-link"]);
      expect(packed.fileCount).toBe(1);
      expect(packed.sha256).toMatch(/^[a-f0-9]{64}$/);

      const archivePath = path.join(tmpBase, "out.tar.gz");
      await fs.writeFile(archivePath, packed.gzipped);
      const listed = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" })
        .trim()
        .split("\n");
      expect(listed).toContain("src/app.txt");
      expect(listed).not.toContain("escape-link");

      // 3. Enforces maxUnpackedBytes cap
      await expect(
        packDirectoryToTarGz(rootDir, { escapingSymlinks: "skip", maxUnpackedBytes: 4 }),
      ).rejects.toThrow(ValidationError);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("uploads/downloads local files and runs uploadTree with temp archive cleanup", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "gmi-node-files-"));
    const localFile = path.join(tmpBase, "in.txt");
    const downloadDest = path.join(tmpBase, "sub", "out.txt");
    const treeDir = path.join(tmpBase, "tree");

    const commandsRun: string[] = [];
    const dpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/files") {
        sendJson(res, 200, [{ path: req.query.get("path") ?? "/tmp/x", name: "x", type: "file" }]);
        return;
      }
      if (req.method === "GET" && req.path === "/files") {
        res.statusCode = 200;
        res.setHeader("content-disposition", 'attachment; filename="in.txt"');
        res.end("downloaded-content");
        return;
      }
      if (req.method === "POST" && req.path === "/executions") {
        const body = req.json as { parameters: { command: string } };
        commandsRun.push(body.parameters.command);
        sendJson(res, 200, {
          request_id: "e1",
          execution_id: "exec-1",
          status: "succeeded",
          exit_code: 0,
          stdout: "",
          stderr: "",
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
          sandbox_access_token: "dp-tok",
          state: "running",
        },
      });
    });

    try {
      await fs.writeFile(localFile, "local-bytes");
      await fs.mkdir(treeDir, { recursive: true });
      await fs.writeFile(path.join(treeDir, ".dockerignore"), "ignored.log\n");
      await fs.writeFile(path.join(treeDir, "ignored.log"), "skip me");
      await fs.writeFile(path.join(treeDir, "keep.txt"), "keep me");

      const client = new SandboxClient({
        apiKey: "cp-key",
        baseUrl: cpServer.url,
        dataPlaneUrlBuilder: () => dpServer.url,
      });
      const sb = await client.sandboxes.create({ templateId: "tpl-1" });

      await uploadFileFromPath(sb, localFile, "/workspace/in.txt");
      await downloadFileToPath(sb, "/workspace/in.txt", downloadDest);
      expect(await fs.readFile(downloadDest, "utf8")).toBe("downloaded-content");

      const treeRes = await uploadTree(sb, treeDir, "/workspace/app", { useDockerignore: true });
      expect(treeRes.fileCount).toBe(2); // .dockerignore + keep.txt (ignored.log skipped)
      expect(commandsRun).toHaveLength(2);
      expect(commandsRun[0]).toContain("tar -xzf");
      expect(commandsRun[1]).toContain("rm -f --");
    } finally {
      await Promise.all([cpServer.close(), dpServer.close()]);
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("runs createTemplateFromDockerfileDir split upload + build flow end-to-end", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "gmi-dockerfile-"));
    let putBytes = 0;
    let startedDockerfile = "";

    const stagingServer = await startMockServer((req, res) => {
      putBytes = req.body.byteLength;
      res.statusCode = 200;
      res.end();
    });

    const cpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/templates") {
        sendJson(res, 202, {
          request_id: "t1",
          data: { id: "tpl-df", build_id: "bld-df", status: "waiting" },
        });
        return;
      }
      if (req.method === "POST" && req.path === "/templates/tpl-df/files") {
        sendJson(res, 201, {
          request_id: "f1",
          data: {
            id: "file-df",
            state: "pending",
            upload: { method: "PUT", url: `${stagingServer.url}/put-context`, headers: {} },
          },
        });
        return;
      }
      if (req.method === "GET" && req.path === "/templates/tpl-df/files/file-df") {
        sendJson(res, 200, {
          request_id: "f2",
          data: { id: "file-df", state: "ready" },
        });
        return;
      }
      if (req.method === "POST" && req.path === "/templates/tpl-df/builds/bld-df") {
        const body = req.json as { source: { dockerfile: string } };
        startedDockerfile = body.source.dockerfile;
        sendJson(res, 202, {
          request_id: "b1",
          data: { id: "bld-df", template_id: "tpl-df", status: "building" },
        });
        return;
      }
      sendJson(res, 404, { code: "Resource.NotFound", message: "not found" });
    });

    try {
      await fs.writeFile(
        path.join(tmpBase, "Dockerfile"),
        "FROM python:3.12-slim\nCOPY app.py /app/app.py\n",
      );
      await fs.writeFile(path.join(tmpBase, "app.py"), 'print("ok")\n');

      const client = new SandboxClient({ apiKey: "cp-key", baseUrl: cpServer.url, sleep: async () => {} });
      const res = await createTemplateFromDockerfileDir(client, {
        name: "my-df-template",
        contextDir: tmpBase,
        resources: { type: "preset", product: "gmi.sandbox.small" },
        idempotencyKey: "df-idem-1",
        contextDestination: "/tmp/build-ctx",
      });

      expect(res.template.id).toBe("tpl-df");
      expect(res.build.status).toBe("building");
      expect(putBytes).toBe(res.archiveBytes);
      expect(startedDockerfile).toContain("COPY /tmp/build-ctx/app.py /app/app.py");
    } finally {
      await Promise.all([cpServer.close(), stagingServer.close()]);
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });
});
