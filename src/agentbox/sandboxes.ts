import {
  asAgentSlug,
  asSandboxId,
  type AgentSlug,
  type ExecutionId,
  type SandboxId,
} from "../core/brands.js";
import { asOptionalString, asRecord, decodeBrand, parseJsonBytes } from "../core/decode.js";
import { TerminalStateError, ValidationError } from "../core/errors.js";
import { openManagedSandbox, type DisposableHandle } from "../core/lifecycle.js";
import { buildMultipartFileForm, withMetadataQuery, type PlaneClient } from "../core/plane.js";
import { pollUntil } from "../core/polling.js";
import { parseSseStream } from "../core/sse.js";
import {
  assertPositiveInteger,
  encodePathSegment,
  extractFilenameFromContentDisposition,
  validateMetadata,
  validateSandboxPath,
} from "../core/validation.js";
import {
  decodeAgentBoxExecution,
  decodeAgentBoxExpiry,
  decodeAgentBoxPage,
  decodeAgentBoxPause,
  decodeAgentBoxResume,
  decodeAgentBoxSandboxRecord,
  decodeAgentBoxSnapshotRecord,
} from "./decoders.js";
import {
  AgentBoxShellSession,
  connectAgentBoxShell,
  decodeAgentBoxShellMessage,
} from "./shell.js";
import type { AgentBoxSnapshot, AgentBoxSnapshotCollection } from "./snapshots.js";
import type {
  AgentBoxExecuteInput,
  AgentBoxExecution,
  AgentBoxFileDownload,
  AgentBoxPage,
  AgentBoxRequestOptions,
  AgentBoxSandboxExpiry,
  AgentBoxSandboxListParams,
  AgentBoxSandboxPause,
  AgentBoxSandboxRecord,
  AgentBoxSandboxResume,
  AgentBoxShellOptions,
  AgentBoxUploadFileInput,
  AgentBoxWaitOptions,
  LaunchSandboxInput,
  StreamEvent,
} from "./types.js";

export { AgentBoxShellSession, decodeAgentBoxShellMessage };

const DEFAULT_WAIT_RUNNING_MS = 300_000;
const DEFAULT_WAIT_POLL_MS = 2_000;
const WAIT_FAILURE_STATUSES = new Set(["error", "deleted", "stopped", "stopping"]);

export const AGENTBOX_V1_METADATA_LIMITS = {
  maxKeys: 32,
  maxKeyBytes: 63,
  maxValueBytes: 256,
  keyPattern: /^[A-Za-z0-9_.-]{1,63}$/,
  reservedKeys: ["source", "task_name"],
} as const;

export class AgentBoxSandbox {
  private current: AgentBoxSandboxRecord;
  private readonly collection: AgentBoxSandboxCollection;

  constructor(collection: AgentBoxSandboxCollection, record: AgentBoxSandboxRecord) {
    this.collection = collection;
    this.current = record;
  }

  get data(): AgentBoxSandboxRecord {
    return this.current;
  }

  get id(): SandboxId {
    return this.current.id;
  }

  get status(): string {
    return this.current.status;
  }

  get agentSlug(): AgentSlug | undefined {
    return this.current.agentSlug;
  }

  get idcName(): string {
    return this.current.idcName;
  }

  get metadata(): Readonly<Record<string, string>> {
    return this.current.metadata;
  }

  async refresh(options?: AgentBoxRequestOptions): Promise<AgentBoxSandbox> {
    const fresh = await this.collection.get(this.current.id, options);
    this.current = {
      ...fresh.data,
      agentSlug: fresh.data.agentSlug ?? this.current.agentSlug,
    };
    return this;
  }

  async waitUntilRunning(options?: AgentBoxWaitOptions): Promise<AgentBoxSandbox> {
    return pollUntil<AgentBoxSandbox>({
      timeoutMs: options?.timeoutMs ?? DEFAULT_WAIT_RUNNING_MS,
      pollIntervalMs: options?.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS,
      resource: `sandbox ${this.current.id}`,
      signal: options?.signal,
      sleep: this.collection.sleep,
      now: this.collection.now,
      check: async () => {
        await this.refresh({ signal: options?.signal });
        if (this.current.status === "running") {
          return { done: true, value: this };
        }
        if (WAIT_FAILURE_STATUSES.has(this.current.status)) {
          throw new TerminalStateError(
            this.current.lastError ||
              `Sandbox ${this.current.id} reached terminal status "${this.current.status}"`,
            { state: this.current.status, statusReason: this.current.lastError || undefined },
          );
        }
        return { done: false, state: this.current.status };
      },
    });
  }

  async delete(options?: AgentBoxRequestOptions): Promise<void> {
    await this.collection.delete(this.current.id, options);
    this.current = { ...this.current, status: "deleted" };
  }

  async setTimeout(
    timeoutSeconds: number,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSandboxExpiry> {
    const expiry = await this.collection.setTimeout(this.current.id, timeoutSeconds, options);
    this.current = {
      ...this.current,
      expiresAt: expiry.expiresAt,
      expiryPinned: expiry.expiryPinned,
    };
    return expiry;
  }

  async pause(options?: AgentBoxRequestOptions): Promise<AgentBoxSandboxPause> {
    const res = await this.collection.pause(this.current.id, options);
    this.current = { ...this.current, status: res.state };
    return res;
  }

  async resume(options?: {
    readonly timeoutSeconds?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<AgentBoxSandboxResume> {
    const res = await this.collection.resume(this.current.id, options);
    this.current = {
      ...this.current,
      status: res.state,
      expiryPinned: res.expiryPinned || this.current.expiryPinned,
    };
    return res;
  }

  stream(options?: { readonly signal?: AbortSignal | undefined }): AsyncIterable<StreamEvent> {
    return this.collection.stream(this.current.id, options);
  }

  async execute(input: AgentBoxExecuteInput): Promise<AgentBoxExecution> {
    return this.collection.execute(this.current.id, input);
  }

  async getExecution(
    executionId: ExecutionId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxExecution> {
    return this.collection.getExecution(this.current.id, executionId, options);
  }

  async cancelExecution(
    executionId: ExecutionId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxExecution> {
    return this.collection.cancelExecution(this.current.id, executionId, options);
  }

  async uploadFile(
    input: AgentBoxUploadFileInput,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    return this.collection.uploadFile(this.current.id, input);
  }

  async downloadFile(
    path: string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxFileDownload> {
    return this.collection.downloadFile(this.current.id, path, options);
  }

  async createSnapshot(options?: {
    readonly name?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<AgentBoxSnapshot> {
    return this.collection.createSnapshot(this.current.id, {
      name: options?.name,
      agentSlug: this.current.agentSlug,
      signal: options?.signal,
    });
  }

  async shell(options?: AgentBoxShellOptions): Promise<AgentBoxShellSession> {
    return this.collection.shell(this.current.id, options);
  }
}

export class AgentBoxSandboxCollection {
  private readonly plane: PlaneClient;
  private readonly snapshots: AgentBoxSnapshotCollection;

  constructor(plane: PlaneClient, snapshots: AgentBoxSnapshotCollection) {
    this.plane = plane;
    this.snapshots = snapshots;
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.plane.sleep;
  }

  get now(): (() => number) | undefined {
    return this.plane.now;
  }

  open(
    slug: AgentSlug | string,
    input: LaunchSandboxInput,
    waitOptions?: AgentBoxWaitOptions,
  ): Promise<DisposableHandle<AgentBoxSandbox>> {
    return openManagedSandbox(() => this.launch(slug, input), waitOptions);
  }

  async launchInternal(
    slug: AgentSlug | string,
    input: LaunchSandboxInput,
    resolvedIdcName: string,
    templateId?: string,
  ): Promise<AgentBoxSandbox> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const hasSnapshot = input.snapshotId !== undefined && input.snapshotId.trim().length > 0;
    if (!hasSnapshot && resolvedIdcName.trim().length === 0) {
      throw new ValidationError(
        "idcName is required when launching a sandbox without snapshotId",
      );
    }
    if (input.metadata !== undefined) {
      validateMetadata(input.metadata, AGENTBOX_V1_METADATA_LIMITS);
    }
    if (input.timeoutSeconds !== undefined) {
      assertPositiveInteger(input.timeoutSeconds, "timeoutSeconds", 60);
    }

    const body: Record<string, unknown> = {};
    if (!hasSnapshot && resolvedIdcName.length > 0) {
      body["idc_name"] = resolvedIdcName;
    } else if (hasSnapshot && input.idcName) {
      body["idc_name"] = input.idcName;
    }
    if (input.instanceType !== undefined && input.instanceType.length > 0) {
      body["instance_type"] = input.instanceType;
    }
    if (input.env !== undefined) body["env"] = input.env;
    if (input.displayName !== undefined && input.displayName.length > 0) {
      body["display_name"] = input.displayName;
    }
    if (input.assignPublicIp !== undefined) body["assign_public_ip"] = input.assignPublicIp;
    if (input.ports !== undefined) body["ports"] = input.ports;
    if (input.storages !== undefined) body["storages"] = input.storages;
    if (templateId !== undefined && templateId.length > 0) body["template_id"] = templateId;
    if (input.metadata !== undefined && Object.keys(input.metadata).length > 0) {
      body["metadata"] = input.metadata;
    }
    if (input.timeoutSeconds !== undefined) {
      body["timeout_seconds"] = input.timeoutSeconds;
    }
    if (hasSnapshot) {
      body["snapshot_id"] = input.snapshotId;
    }

    const resp = await this.plane.request("POST", `/deployments/${encodedSlug}/tasks`, {
      json: body,
      signal: input.signal,
    });

    const payload = asRecord(parseJsonBytes(resp.body, "launchSandbox"), "launchSandbox");
    const rawTaskId = payload["task_id"] ?? payload["id"];
    const taskIdPath =
      payload["task_id"] !== undefined ? "launchSandbox.task_id" : "launchSandbox.id";
    const taskId = decodeBrand(rawTaskId, taskIdPath, asSandboxId);
    const status =
      asOptionalString(payload["status"], "launchSandbox.status") ??
      asOptionalString(payload["task_status"], "launchSandbox.task_status") ??
      "creating";

    const record = decodeAgentBoxSandboxRecord(
      {
        deployment_slug: slug,
        idc_name: resolvedIdcName,
        instance_type: input.instanceType ?? "",
        display_name: input.displayName ?? "",
        metadata: input.metadata ?? {},
        expiry_pinned: input.timeoutSeconds !== undefined,
        ...(hasSnapshot ? { source_snapshot_id: input.snapshotId } : {}),
        ...payload,
        id: taskId,
        task_status: status,
      },
      "launchSandbox",
    );

    return new AgentBoxSandbox(this, record);
  }

  async launch(slug: AgentSlug | string, input: LaunchSandboxInput): Promise<AgentBoxSandbox> {
    return this.launchInternal(slug, input, input.idcName ?? "");
  }

  async list(params?: AgentBoxSandboxListParams): Promise<AgentBoxPage<AgentBoxSandbox>> {
    const page = params?.page ?? 1;
    const pageSize = params?.pageSize ?? 20;
    const statusStr =
      params?.status === undefined
        ? undefined
        : typeof params.status === "string"
          ? params.status
          : params.status.length > 0
            ? params.status.join(",")
            : undefined;

    const query = withMetadataQuery(
      {
        page,
        page_size: pageSize,
        deployment_id: params?.agentId,
        status: statusStr,
      },
      params?.metadata,
    );

    const resp = await this.plane.request("GET", "/tasks", {
      query,
      signal: params?.signal,
    });

    const decoded = decodeAgentBoxPage(
      resp.body,
      "listSandboxes",
      page,
      pageSize,
      decodeAgentBoxSandboxRecord,
    );
    return {
      ...decoded,
      items: decoded.items.map((r) => new AgentBoxSandbox(this, r)),
    };
  }

  async get(
    sandboxId: SandboxId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSandbox> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.plane.request("GET", `/tasks/${encodedId}`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const record = decodeAgentBoxSandboxRecord(
      parseJsonBytes(resp.body, "getSandbox"),
      "getSandbox",
    );
    return new AgentBoxSandbox(this, record);
  }

  async delete(sandboxId: SandboxId | string, options?: AgentBoxRequestOptions): Promise<void> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    await this.plane.request("DELETE", `/tasks/${encodedId}`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
  }

  async setTimeout(
    sandboxId: SandboxId | string,
    timeoutSeconds: number,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSandboxExpiry> {
    assertPositiveInteger(timeoutSeconds, "timeoutSeconds", 60);
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.plane.request("POST", `/tasks/${encodedId}/timeout`, {
      json: { timeout_seconds: timeoutSeconds },
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeAgentBoxExpiry(resp.body);
  }

  async pause(
    sandboxId: SandboxId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSandboxPause> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.plane.request("POST", `/tasks/${encodedId}/pause`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeAgentBoxPause(resp.body);
  }

  async resume(
    sandboxId: SandboxId | string,
    options?: {
      readonly timeoutSeconds?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AgentBoxSandboxResume> {
    if (options?.timeoutSeconds !== undefined) {
      assertPositiveInteger(options.timeoutSeconds, "timeoutSeconds", 60);
    }
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const body =
      options?.timeoutSeconds !== undefined
        ? { timeout_seconds: options.timeoutSeconds }
        : undefined;
    const resp = await this.plane.request("POST", `/tasks/${encodedId}/resume`, {
      ...(body !== undefined ? { json: body } : {}),
      signal: options?.signal,
    });
    return decodeAgentBoxResume(resp.body);
  }

  stream(
    sandboxId: SandboxId | string,
    options?: { readonly signal?: AbortSignal | undefined },
  ): AsyncIterable<StreamEvent> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const plane = this.plane;
    return {
      async *[Symbol.asyncIterator]() {
        const resp = await plane.requestStream("GET", `/tasks/${encodedId}/stream`, {
          headers: { Accept: "text/event-stream" },
          signal: options?.signal,
        });
        yield* parseSseStream(resp.stream, { signal: options?.signal });
      },
    };
  }

  async execute(
    sandboxId: SandboxId | string,
    input: AgentBoxExecuteInput,
  ): Promise<AgentBoxExecution> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const wait = input.wait ?? true;
    if (wait && input.waitTimeoutSeconds !== undefined) {
      assertPositiveInteger(input.waitTimeoutSeconds, "waitTimeoutSeconds", 1, 25);
    }
    const body: Record<string, unknown> = {
      command: input.command,
      wait,
    };
    if (wait && input.waitTimeoutSeconds !== undefined) {
      body["wait_timeout_seconds"] = input.waitTimeoutSeconds;
    }

    const resp = await this.plane.request("POST", `/tasks/${encodedId}/executions`, {
      json: body,
      signal: input.signal,
    });
    return decodeAgentBoxExecution(resp.body, resp.status);
  }

  async getExecution(
    sandboxId: SandboxId | string,
    executionId: ExecutionId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxExecution> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const encodedExecId = encodePathSegment(executionId, "executionId");
    const resp = await this.plane.request(
      "GET",
      `/tasks/${encodedId}/executions/${encodedExecId}`,
      {
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      },
    );
    return decodeAgentBoxExecution(resp.body, resp.status);
  }

  async cancelExecution(
    sandboxId: SandboxId | string,
    executionId: ExecutionId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxExecution> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const encodedExecId = encodePathSegment(executionId, "executionId");
    const resp = await this.plane.request(
      "POST",
      `/tasks/${encodedId}/executions/${encodedExecId}/cancel`,
      {
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      },
    );
    return decodeAgentBoxExecution(resp.body, resp.status);
  }

  async uploadFile(
    sandboxId: SandboxId | string,
    input: AgentBoxUploadFileInput,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const validPath = validateSandboxPath(input.path);
    const filename = input.filename ?? extractFilenameFromContentDisposition(null, validPath);
    const form = buildMultipartFileForm(input.content, filename);

    const resp = await this.plane.request("POST", `/tasks/${encodedId}/files`, {
      query: { path: validPath },
      body: form,
      signal: input.signal,
    });
    if (resp.body.byteLength === 0) {
      return [];
    }
    const parsed = parseJsonBytes(resp.body, "uploadFile");
    if (Array.isArray(parsed)) {
      return parsed.map((item, idx) => asRecord(item, `uploadFile[${idx}]`));
    }
    return [asRecord(parsed, "uploadFile")];
  }

  async downloadFile(
    sandboxId: SandboxId | string,
    sandboxPath: string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxFileDownload> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const validPath = validateSandboxPath(sandboxPath);
    const resp = await this.plane.request("GET", `/tasks/${encodedId}/files`, {
      query: { path: validPath },
      headers: { Accept: "*/*" },
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return {
      content: resp.body,
      filename: extractFilenameFromContentDisposition(
        resp.headers.get("content-disposition"),
        validPath,
      ),
      headers: resp.headers,
    };
  }

  async createSnapshot(
    sandboxId: SandboxId | string,
    options?: {
      readonly name?: string | undefined;
      readonly agentSlug?: AgentSlug | string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AgentBoxSnapshot> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    if (options?.name !== undefined && options.name.length > 255) {
      throw new ValidationError("Snapshot name must be at most 255 characters");
    }
    const body = options?.name ? { name: options.name } : undefined;
    const resp = await this.plane.request("POST", `/tasks/${encodedId}/snapshots`, {
      ...(body !== undefined ? { json: body } : {}),
      signal: options?.signal,
    });
    const root = asRecord(parseJsonBytes(resp.body, "createSnapshot"), "createSnapshot");
    const slugBrand =
      options?.agentSlug && options.agentSlug.length > 0
        ? asAgentSlug(options.agentSlug)
        : undefined;
    return this.snapshots.wrap(
      decodeAgentBoxSnapshotRecord(root["snapshot"] ?? root, "createSnapshot.snapshot", slugBrand),
    );
  }

  async shell(
    sandboxId: SandboxId | string,
    options?: AgentBoxShellOptions,
  ): Promise<AgentBoxShellSession> {
    return connectAgentBoxShell(this.plane, sandboxId, options);
  }
}
