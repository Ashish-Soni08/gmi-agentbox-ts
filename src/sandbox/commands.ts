import type { ExecutionId, SandboxId } from "../core/brands.js";
import { ConflictError, WaitTimeoutError } from "../core/errors.js";
import type { QueryParams } from "../core/http.js";
import { pollUntil } from "../core/polling.js";
import { assertPositiveInteger, encodePathSegment } from "../core/validation.js";
import { decodeExecution } from "./decoders.js";
import type { DataPlaneDeps } from "./deps.js";
import type {
  ExecutionData,
  FailedExecution,
  NonTerminalExecution,
  RequestOptions,
  RunCommandInput,
  SucceededExecution,
  WaitExecutionOptions,
} from "./types.js";

const DEFAULT_WAIT_EXEC_TIMEOUT_MS = 300_000;
const DEFAULT_WAIT_EXEC_POLL_MS = 1_000;

export function isTerminalExecutionStatus(status: ExecutionData["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "timed_out"
  );
}

export type ExecutionResult =
  | (Execution & NonTerminalExecution)
  | (Execution & SucceededExecution)
  | (Execution & FailedExecution);

export class Execution {
  private current: ExecutionData;
  private readonly commands: SandboxCommands;

  constructor(commands: SandboxCommands, data: ExecutionData) {
    this.commands = commands;
    this.current = data;
  }

  get data(): ExecutionData {
    return this.current;
  }

  get executionId(): ExecutionId {
    return this.current.executionId;
  }

  get sandboxId(): SandboxId | undefined {
    return this.current.sandboxId;
  }

  get requestId(): string | undefined {
    return this.current.requestId;
  }

  get status(): ExecutionData["status"] {
    return this.current.status;
  }

  get exitCode(): number | null {
    return this.current.exitCode;
  }

  get stdout(): string {
    return this.current.stdout;
  }

  get stderr(): string {
    return this.current.stderr;
  }

  get stdoutTruncated(): boolean {
    return this.current.stdoutTruncated;
  }

  get stderrTruncated(): boolean {
    return this.current.stderrTruncated;
  }

  get terminationReason(): string | undefined {
    return this.current.terminationReason;
  }

  get failureReason(): string | undefined {
    return this.current.failureReason;
  }

  get startedAt(): string | undefined {
    return this.current.startedAt;
  }

  get completedAt(): string | undefined {
    return this.current.completedAt;
  }

  get accepted(): boolean {
    return this.current.accepted;
  }

  get isTerminal(): boolean {
    return isTerminalExecutionStatus(this.current.status);
  }

  isSucceeded(): this is Execution & SucceededExecution {
    return this.current.status === "succeeded";
  }

  isNonTerminal(): this is Execution & NonTerminalExecution {
    return !this.isTerminal;
  }

  isFailed(): this is Execution & FailedExecution {
    return (
      this.current.status === "failed" ||
      this.current.status === "cancelled" ||
      this.current.status === "timed_out"
    );
  }

  async refresh(options?: RequestOptions): Promise<ExecutionResult> {
    const fresh = await this.commands.get(this.current.executionId, options);
    this.current = fresh.data;
    return this as ExecutionResult;
  }

  async cancel(options?: RequestOptions): Promise<ExecutionResult> {
    const updated = await this.commands.cancel(this.current.executionId, options);
    this.current = updated.data;
    return this as ExecutionResult;
  }

  async wait(options?: WaitExecutionOptions): Promise<ExecutionResult> {
    if (this.isTerminal) {
      return this as ExecutionResult;
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_EXEC_TIMEOUT_MS;
    const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_WAIT_EXEC_POLL_MS;
    const cancelOnTimeout = options?.cancelOnTimeout ?? true;

    try {
      return await pollUntil<ExecutionResult>({
        timeoutMs,
        pollIntervalMs,
        resource: `execution ${this.current.executionId}`,
        signal: options?.signal,
        sleep: this.commands.sleep,
        now: this.commands.now,
        check: async () => {
          await this.refresh({ signal: options?.signal });
          if (this.isTerminal) {
            return { done: true, value: this as ExecutionResult };
          }
          return { done: false, state: this.current.status };
        },
      });
    } catch (error) {
      if (error instanceof WaitTimeoutError && cancelOnTimeout) {
        try {
          await this.cancel({ signal: options?.signal });
        } catch (cancelErr) {
          // If completion beat cancel (409), refresh and return the completed execution.
          if (cancelErr instanceof ConflictError) {
            try {
              await this.refresh({ signal: options?.signal });
              if (this.isTerminal) {
                return this as ExecutionResult;
              }
            } catch {
              // Preserve the original WaitTimeoutError if refresh fails.
            }
          }
        }
      }
      throw error;
    }
  }
}

export class SandboxCommands {
  private readonly deps: DataPlaneDeps;

  constructor(deps: DataPlaneDeps) {
    this.deps = deps;
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.deps.plane.sleep;
  }

  get now(): (() => number) | undefined {
    return this.deps.plane.now;
  }

  async run(input: RunCommandInput): Promise<ExecutionResult> {
    if (input.waitTimeoutSeconds !== undefined) {
      assertPositiveInteger(input.waitTimeoutSeconds, "waitTimeoutSeconds", 1, 25);
    }
    if (input.executionTimeoutSeconds !== undefined) {
      assertPositiveInteger(input.executionTimeoutSeconds, "executionTimeoutSeconds", 1, 3600);
    }

    const query: QueryParams = {
      wait: input.wait,
      wait_timeout_seconds: input.waitTimeoutSeconds,
    };

    const parameters: Record<string, unknown> = {
      command: input.command,
    };
    if (input.envs !== undefined) {
      parameters["envs"] = input.envs;
    }
    if (input.cwd !== undefined) {
      parameters["cwd"] = input.cwd;
    }
    if (input.user !== undefined) {
      parameters["user"] = input.user;
    }
    if (input.executionTimeoutSeconds !== undefined) {
      parameters["execution_timeout_seconds"] = input.executionTimeoutSeconds;
    }

    const resp = await this.deps.plane.request("POST", "/executions", {
      query,
      json: {
        action: "exec",
        parameters,
      },
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
    });

    return new Execution(this, decodeExecution(resp.body, resp.status)) as ExecutionResult;
  }

  async get(executionId: ExecutionId | string, options?: RequestOptions): Promise<ExecutionResult> {
    const encodedId = encodePathSegment(executionId, "executionId");
    const resp = await this.deps.plane.request("GET", `/executions/${encodedId}`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return new Execution(this, decodeExecution(resp.body, resp.status)) as ExecutionResult;
  }

  async cancel(
    executionId: ExecutionId | string,
    options?: RequestOptions,
  ): Promise<ExecutionResult> {
    const encodedId = encodePathSegment(executionId, "executionId");
    const resp = await this.deps.plane.request("POST", `/executions/${encodedId}/cancel`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return new Execution(this, decodeExecution(resp.body, resp.status)) as ExecutionResult;
  }
}
