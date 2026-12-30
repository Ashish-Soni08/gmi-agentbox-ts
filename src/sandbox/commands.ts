import type { ExecutionId } from "../core/brands.js";
import { ConflictError, WaitTimeoutError } from "../core/errors.js";
import { buildUrl, type HttpTransport, type QueryParams } from "../core/http.js";
import { pollUntil } from "../core/polling.js";
import { assertPositiveInteger, encodePathSegment } from "../core/validation.js";
import { decodeExecution } from "./decoders.js";
import type {
  DataPlaneConnection,
  ExecutionData,
  RequestOptions,
  RunCommandInput,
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

export interface DataPlaneDeps {
  readonly transport: HttpTransport;
  readonly connection: DataPlaneConnection;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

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

  get accepted(): boolean {
    return this.current.accepted;
  }

  get isTerminal(): boolean {
    return isTerminalExecutionStatus(this.current.status);
  }

  async refresh(options?: RequestOptions): Promise<Execution> {
    const fresh = await this.commands.get(this.current.executionId, options);
    this.current = fresh.data;
    return this;
  }

  async cancel(options?: RequestOptions): Promise<Execution> {
    const updated = await this.commands.cancel(this.current.executionId, options);
    this.current = updated.data;
    return this;
  }

  async wait(options?: WaitExecutionOptions): Promise<Execution> {
    if (this.isTerminal) {
      return this;
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_EXEC_TIMEOUT_MS;
    const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_WAIT_EXEC_POLL_MS;
    const cancelOnTimeout = options?.cancelOnTimeout ?? true;

    try {
      return await pollUntil<Execution>({
        timeoutMs,
        pollIntervalMs,
        resource: `execution ${this.current.executionId}`,
        signal: options?.signal,
        sleep: this.commands.sleep,
        now: this.commands.now,
        check: async () => {
          await this.refresh({ signal: options?.signal });
          if (this.isTerminal) {
            return { done: true, value: this };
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
            await this.refresh({ signal: options?.signal });
            if (this.isTerminal) {
              return this;
            }
          }
        }
      }
      throw error;
    }
  }
}

export class SandboxCommands {
  private readonly transport: HttpTransport;
  private readonly connection: DataPlaneConnection;
  readonly sleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now: (() => number) | undefined;

  constructor(deps: DataPlaneDeps) {
    this.transport = deps.transport;
    this.connection = deps.connection;
    this.sleep = deps.sleep;
    this.now = deps.now;
  }

  private dpHeaders(): Record<string, string> {
    return {
      Accept: "application/json",
      "X-Access-Token": this.connection.accessToken,
    };
  }

  async run(input: RunCommandInput): Promise<Execution> {
    if (input.waitTimeoutSeconds !== undefined) {
      assertPositiveInteger(input.waitTimeoutSeconds, "waitTimeoutSeconds", 1, 25);
    }
    if (input.executionTimeoutSeconds !== undefined) {
      assertPositiveInteger(input.executionTimeoutSeconds, "executionTimeoutSeconds", 1, 3600);
    }

    const query: Record<string, string | number | boolean | undefined> = {};
    if (input.wait !== undefined) {
      query["wait"] = input.wait;
    }
    if (input.waitTimeoutSeconds !== undefined) {
      query["wait_timeout_seconds"] = input.waitTimeoutSeconds;
    }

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

    const resp = await this.transport.request({
      method: "POST",
      url: buildUrl(this.connection.dataPlaneUrl, "/executions", query as QueryParams),
      headers: this.dpHeaders(),
      json: {
        action: "exec",
        parameters,
      },
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
    });

    return new Execution(this, decodeExecution(resp.body, resp.status));
  }

  async get(executionId: ExecutionId | string, options?: RequestOptions): Promise<Execution> {
    const encodedId = encodePathSegment(executionId, "executionId");
    const resp = await this.transport.request({
      method: "GET",
      url: buildUrl(this.connection.dataPlaneUrl, `/executions/${encodedId}`),
      headers: this.dpHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return new Execution(this, decodeExecution(resp.body, resp.status));
  }

  async cancel(executionId: ExecutionId | string, options?: RequestOptions): Promise<Execution> {
    const encodedId = encodePathSegment(executionId, "executionId");
    const resp = await this.transport.request({
      method: "POST",
      url: buildUrl(this.connection.dataPlaneUrl, `/executions/${encodedId}/cancel`),
      headers: this.dpHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return new Execution(this, decodeExecution(resp.body, resp.status));
  }
}
