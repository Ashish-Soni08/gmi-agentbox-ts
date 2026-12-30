import { describe, expect, it } from "vitest";
import {
  ExecutionUserNotFoundError,
  RateLimitError,
  SandboxClient,
  WaitTimeoutError,
} from "../../src/sandbox.js";
import { sendJson, startMockServer } from "../helpers/mock-server.js";

describe("SandboxCommands (data-plane exec)", () => {
  it("runs async command (202), polls to succeeded, and handles cancel-on-timeout race (409 -> returns completed)", async () => {
    let pollCount = 0;
    let mode: "normal" | "race-complete" | "timeout-cancel" = "normal";

    const dpServer = await startMockServer((req, res) => {
      if (req.method === "POST" && req.path === "/executions") {
        sendJson(res, 202, {
          request_id: "r-exec",
          execution_id: "exec-99",
          sandbox_id: "sb-1",
          status: "running",
        });
        return;
      }
      if (req.method === "GET" && req.path === "/executions/exec-99") {
        pollCount += 1;
        if (mode === "normal" && pollCount >= 2) {
          sendJson(res, 200, {
            request_id: "r-get",
            execution_id: "exec-99",
            sandbox_id: "sb-1",
            status: "succeeded",
            exit_code: 0,
            stdout: "done",
            stderr: "",
            stdout_truncated: true,
            stderr_truncated: false,
          });
          return;
        }
        if (mode === "race-complete" && pollCount >= 2) {
          sendJson(res, 200, {
            request_id: "r-get-race",
            execution_id: "exec-99",
            sandbox_id: "sb-1",
            status: "succeeded",
            exit_code: 0,
            stdout: "finished-just-in-time",
            stderr: "",
          });
          return;
        }
        sendJson(res, 200, {
          request_id: "r-poll",
          execution_id: "exec-99",
          sandbox_id: "sb-1",
          status: "running",
          exit_code: null,
        });
        return;
      }
      if (req.method === "POST" && req.path === "/executions/exec-99/cancel") {
        if (mode === "race-complete") {
          sendJson(res, 409, { code: "Resource.StateConflict", message: "already terminal" });
          return;
        }
        sendJson(res, 202, {
          request_id: "r-cancel",
          execution_id: "exec-99",
          sandbox_id: "sb-1",
          status: "cancelling",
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
      let nowMs = 1000;
      const client = new SandboxClient({
        apiKey: "cp-key",
        baseUrl: cpServer.url,
        dataPlaneUrlBuilder: () => dpServer.url,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      });
      const sb = await client.sandboxes.create({ templateId: "tpl-1" });

      // 1. Normal async poll to succeeded
      const exec = await sb.commands.run({
        command: "long-job",
        cwd: "/workspace",
        envs: { FOO: "bar" },
        user: "sandbox",
        executionTimeoutSeconds: 120,
        wait: false,
        idempotencyKey: "exec-idem-1",
      });
      expect(exec.accepted).toBe(true);
      expect(exec.status).toBe("running");
      expect(exec.exitCode).toBeNull();

      await exec.wait({ timeoutMs: 5000, pollIntervalMs: 100 });
      expect(exec.status).toBe("succeeded");
      expect(exec.exitCode).toBe(0);
      expect(exec.stdoutTruncated).toBe(true);
      if (exec.data.status === "succeeded") {
        expect(exec.data.exitCode).toBe(0);
      }

      // 2. Timeout where completion beats cancel (409) returns completed execution
      mode = "race-complete";
      pollCount = 0;
      const exec2 = await sb.commands.run({ command: "race-job", wait: false });
      const completed = await exec2.wait({ timeoutMs: 0, pollIntervalMs: 10, cancelOnTimeout: true });
      expect(completed.status).toBe("succeeded");
      expect(completed.stdout).toBe("finished-just-in-time");

      // 3. Real timeout cancels and throws WaitTimeoutError
      mode = "timeout-cancel";
      pollCount = 0;
      const exec3 = await sb.commands.run({ command: "hang-job", wait: false });
      await expect(
        exec3.wait({ timeoutMs: 0, pollIntervalMs: 10, cancelOnTimeout: true }),
      ).rejects.toThrow(WaitTimeoutError);
    } finally {
      await Promise.all([cpServer.close(), dpServer.close()]);
    }
  });

  it("maps Execution.UserNotFound and 429 concurrency limit errors", async () => {
    const dpServer = await startMockServer((req, res) => {
      const body = req.json as { parameters?: { user?: string } };
      if (body.parameters?.user === "nobody") {
        sendJson(res, 400, { code: "Execution.UserNotFound", message: "no such user" });
        return;
      }
      sendJson(res, 429, {
        code: "Execution.ConcurrencyLimitExceeded",
        message: "max 10 concurrent executions",
      });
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

      await expect(sb.commands.run({ command: "id", user: "nobody" })).rejects.toThrow(
        ExecutionUserNotFoundError,
      );
      await expect(sb.commands.run({ command: "id" })).rejects.toThrow(RateLimitError);
    } finally {
      await Promise.all([cpServer.close(), dpServer.close()]);
    }
  });
});
