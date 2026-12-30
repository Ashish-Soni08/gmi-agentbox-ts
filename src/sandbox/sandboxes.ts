import type { SandboxId, SandboxKey } from "../core/brands.js";
import { TerminalStateError, ValidationError } from "../core/errors.js";
import { buildUrl, type QueryParams } from "../core/http.js";
import { pollUntil } from "../core/polling.js";
import {
  assertPositiveInteger,
  encodePathSegment,
  validateMetadata,
} from "../core/validation.js";
import { SandboxCommands } from "./commands.js";
import {
  decodeCreateOrConnectResult,
  decodeEgressActionResult,
  decodePage,
  decodeSandboxRecord,
  decodeSetTimeoutResult,
  unwrapEnvelope,
} from "./decoders.js";
import { SandboxFiles } from "./files.js";
import { SandboxShell } from "./shell.js";
import {
  SANDBOX_V2_METADATA_LIMITS,
  type ControlPlaneDeps,
  type Snapshot,
  type SnapshotCollection,
} from "./snapshots.js";
import type {
  ConnectSandboxOptions,
  CreateSandboxInput,
  CreateSandboxSnapshotOptions,
  DataPlaneConnection,
  EgressActionResult,
  EgressAllowlist,
  ListSandboxesInput,
  Page,
  RequestOptions,
  ResumeSandboxOptions,
  SandboxRecord,
  SandboxState,
  SetTimeoutResult,
  WaitOptions,
} from "./types.js";

const DEFAULT_WAIT_RUNNING_TIMEOUT_MS = 300_000;
const DEFAULT_WAIT_POLL_MS = 1_500;

const RUNNING_FAILURE_STATES: ReadonlySet<SandboxState> = new Set([
  "failed",
  "deleting",
  "deleted",
]);

const PAUSED_FAILURE_STATES: ReadonlySet<SandboxState> = new Set([
  "failed",
  "deleting",
  "deleted",
]);

export interface SandboxCollectionDeps extends ControlPlaneDeps {
  readonly snapshots: SnapshotCollection;
  readonly dataPlaneUrlBuilder: (key: SandboxKey, domain: string) => string;
}

export class Sandbox {
  protected current: SandboxRecord;
  protected readonly collection: SandboxCollection;

  constructor(collection: SandboxCollection, record: SandboxRecord) {
    this.collection = collection;
    this.current = record;
  }

  get data(): SandboxRecord {
    return this.current;
  }

  get id(): SandboxId {
    return this.current.id;
  }

  get state(): SandboxState {
    return this.current.state;
  }

  get sandboxKey(): SandboxKey | undefined {
    return this.current.sandboxKey;
  }

  get idcName(): string | undefined {
    return this.current.idcName;
  }

  get metadata(): Readonly<Record<string, string>> {
    return this.current.metadata;
  }

  async connect(options?: ConnectSandboxOptions): Promise<ConnectedSandbox> {
    return this.collection.connect(this.current.id, options);
  }

  async refresh(options?: RequestOptions): Promise<Sandbox> {
    const fresh = await this.collection.get(this.current.id, options);
    this.current = fresh.data;
    return this;
  }

  async waitUntilRunning(options?: WaitOptions): Promise<Sandbox> {
    return this.pollState("running", RUNNING_FAILURE_STATES, options);
  }

  async waitUntilPaused(options?: WaitOptions): Promise<Sandbox> {
    return this.pollState("paused", PAUSED_FAILURE_STATES, options);
  }

  async pause(options?: RequestOptions): Promise<Sandbox> {
    const nextState = await this.collection.pause(this.current.id, options);
    this.current = { ...this.current, state: nextState };
    return this;
  }

  async resume(options?: ResumeSandboxOptions): Promise<Sandbox> {
    const nextState = await this.collection.resume(this.current.id, options);
    this.current = { ...this.current, state: nextState };
    return this;
  }

  async setTimeout(timeoutSeconds?: number, options?: RequestOptions): Promise<SetTimeoutResult> {
    const result = await this.collection.setTimeout(this.current.id, timeoutSeconds, options);
    if (result.newEndAt !== undefined) {
      this.current = { ...this.current, endAt: result.newEndAt };
    }
    return result;
  }

  async updateMetadata(
    metadata: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<Sandbox> {
    const updated = await this.collection.updateMetadata(this.current.id, metadata, options);
    this.current = updated.data;
    return this;
  }

  async updateEgressPolicy(
    policy: EgressAllowlist,
    options?: RequestOptions,
  ): Promise<EgressActionResult> {
    const result = await this.collection.updateEgressPolicy(this.current.id, policy, options);
    this.current = {
      ...this.current,
      ...(result.state !== undefined ? { state: result.state } : {}),
      egress: {
        allowedHostnames: policy.allowedHostnames ?? [],
        allowedCidrs: policy.allowedCidrs ?? [],
      },
    };
    return result;
  }

  async createSnapshot(options?: CreateSandboxSnapshotOptions): Promise<Snapshot> {
    return this.collection.snapshots.create({
      sandboxId: this.current.id,
      name: options?.name,
      metadata: options?.metadata,
      idempotencyKey: options?.idempotencyKey,
      signal: options?.signal,
    });
  }

  async delete(options?: RequestOptions): Promise<void> {
    const finalState = await this.collection.delete(this.current.id, options);
    this.current = { ...this.current, state: finalState };
  }

  protected async pollState(
    target: SandboxState,
    failureStates: ReadonlySet<SandboxState>,
    options?: WaitOptions,
  ): Promise<this> {
    return pollUntil<this>({
      timeoutMs: options?.timeoutMs ?? DEFAULT_WAIT_RUNNING_TIMEOUT_MS,
      pollIntervalMs: options?.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS,
      resource: `sandbox ${this.current.id}`,
      signal: options?.signal,
      sleep: this.collection.sleep,
      now: this.collection.now,
      check: async () => {
        await this.refresh({ signal: options?.signal });
        if (this.current.state === target) {
          return { done: true, value: this };
        }
        if (failureStates.has(this.current.state)) {
          const reason =
            this.current.failure?.message ??
            this.current.deletion?.message ??
            `Sandbox ${this.current.id} reached terminal state "${this.current.state}"`;
          throw new TerminalStateError(reason, {
            state: this.current.state,
            statusReason: this.current.failure?.code ?? this.current.deletion?.code,
            deletion: this.current.deletion
              ? ({ ...this.current.deletion } as Readonly<Record<string, unknown>>)
              : undefined,
          });
        }
        return { done: false, state: this.current.state };
      },
    });
  }
}

export class ConnectedSandbox extends Sandbox {
  readonly connection: DataPlaneConnection;
  readonly commands: SandboxCommands;
  readonly files: SandboxFiles;
  readonly shell: SandboxShell;

  constructor(
    collection: SandboxCollection,
    record: SandboxRecord,
    connection: DataPlaneConnection,
  ) {
    super(collection, record);
    this.connection = connection;
    const dpDeps = {
      transport: collection.transport,
      connection,
      sleep: collection.sleep,
      now: collection.now,
    };
    this.commands = new SandboxCommands(dpDeps);
    this.files = new SandboxFiles(dpDeps);
    this.shell = new SandboxShell(dpDeps);
  }

  override async refresh(options?: RequestOptions): Promise<ConnectedSandbox> {
    await super.refresh(options);
    return this;
  }

  override async waitUntilRunning(options?: WaitOptions): Promise<ConnectedSandbox> {
    await super.waitUntilRunning(options);
    return this;
  }

  override async waitUntilPaused(options?: WaitOptions): Promise<ConnectedSandbox> {
    await super.waitUntilPaused(options);
    return this;
  }

  override async updateMetadata(
    metadata: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<ConnectedSandbox> {
    await super.updateMetadata(metadata, options);
    return this;
  }
}

export class SandboxCollection {
  private readonly deps: SandboxCollectionDeps;

  constructor(deps: SandboxCollectionDeps) {
    this.deps = deps;
  }

  get transport() {
    return this.deps.transport;
  }

  get snapshots(): SnapshotCollection {
    return this.deps.snapshots;
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.deps.sleep;
  }

  get now(): (() => number) | undefined {
    return this.deps.now;
  }

  async create(input: CreateSandboxInput): Promise<ConnectedSandbox> {
    const hasTemplate = input.templateId !== undefined && input.templateId.length > 0;
    const hasSnapshot = input.snapshotId !== undefined && input.snapshotId.length > 0;
    if (hasTemplate === hasSnapshot) {
      throw new ValidationError("Provide exactly one of templateId or snapshotId");
    }
    if (input.timeoutSeconds !== undefined) {
      assertPositiveInteger(input.timeoutSeconds, "timeoutSeconds", 1, 86_400);
    }
    if (input.metadata !== undefined) {
      validateMetadata(input.metadata, SANDBOX_V2_METADATA_LIMITS);
    }

    const idcName = input.idcName ?? this.deps.defaultIdcName;
    const body: Record<string, unknown> = {};
    if (hasTemplate) {
      body["template_id"] = input.templateId;
      if (input.product !== undefined) {
        body["product"] = input.product;
      }
    } else {
      body["snapshot_id"] = input.snapshotId;
    }
    if (idcName !== undefined && idcName.length > 0) {
      body["idc_name"] = idcName;
    }
    if (input.timeoutSeconds !== undefined) {
      body["timeout"] = input.timeoutSeconds;
    }
    if (input.envVars !== undefined) {
      body["env_vars"] = input.envVars;
    }
    if (input.metadata !== undefined) {
      body["metadata"] = input.metadata;
    }
    if (input.defaultUser !== undefined) {
      body["default_user"] = {
        username: input.defaultUser.username,
        ...(input.defaultUser.uid !== undefined ? { uid: input.defaultUser.uid } : {}),
      };
    }
    if (input.secure !== undefined) {
      body["secure"] = input.secure;
    }
    if (input.autoPause !== undefined) {
      body["auto_pause"] = input.autoPause;
    }
    if (input.egress !== undefined) {
      body["egress_control"] = input.egress.enabled;
      if (input.egress.enabled) {
        body["egress"] = {
          allowed_hostnames: input.egress.allowedHostnames ?? [],
          allowed_cidrs: input.egress.allowedCidrs ?? [],
        };
      }
    }

    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, "/sandboxes"),
      headers: this.deps.authHeaders(),
      json: body,
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
    });

    const { record, connection } = decodeCreateOrConnectResult(
      resp.body,
      "createSandbox",
      this.deps.dataPlaneUrlBuilder,
    );
    return new ConnectedSandbox(this, record, connection);
  }

  async list(input?: ListSandboxesInput): Promise<Page<Sandbox>> {
    const states =
      input?.state === undefined
        ? undefined
        : Array.isArray(input.state)
          ? input.state
          : [input.state];

    if (states?.includes("deleting")) {
      throw new ValidationError('state filter "deleting" is not supported by Sandbox API v2');
    }

    const query: Record<string, string | number | readonly string[] | undefined> = {
      page: input?.page,
      page_size: input?.pageSize,
      idc_name: input?.idcName,
      state: states,
    };
    if (input?.metadata) {
      for (const [k, v] of Object.entries(input.metadata)) {
        query[`metadata[${k}]`] = v;
      }
    }

    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/sandboxes", query as QueryParams),
      headers: this.deps.authHeaders(),
      signal: input?.signal,
    });

    const page = decodePage(resp.body, "listSandboxes", decodeSandboxRecord);
    return {
      ...page,
      items: page.items.map((record) => new Sandbox(this, record)),
    };
  }

  async get(sandboxId: SandboxId | string, options?: RequestOptions): Promise<Sandbox> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "getSandbox");
    return new Sandbox(this, decodeSandboxRecord(data, "getSandbox.data"));
  }

  async connect(
    sandboxId: SandboxId | string,
    options?: ConnectSandboxOptions,
  ): Promise<ConnectedSandbox> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    if (options?.timeoutSeconds !== undefined) {
      assertPositiveInteger(options.timeoutSeconds, "timeoutSeconds", 1, 86_400);
    }
    const body =
      options?.timeoutSeconds !== undefined ? { timeout: options.timeoutSeconds } : {};
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}/connect`),
      headers: this.deps.authHeaders(),
      json: body,
      signal: options?.signal,
    });
    const { record, connection } = decodeCreateOrConnectResult(
      resp.body,
      "connectSandbox",
      this.deps.dataPlaneUrlBuilder,
    );
    return new ConnectedSandbox(this, record, connection);
  }

  async updateMetadata(
    sandboxId: SandboxId | string,
    metadata: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<Sandbox> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    validateMetadata(metadata, SANDBOX_V2_METADATA_LIMITS);
    const resp = await this.deps.transport.request({
      method: "PATCH",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}`),
      headers: this.deps.authHeaders(),
      json: { metadata },
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "updateSandbox");
    return new Sandbox(this, decodeSandboxRecord(data, "updateSandbox.data"));
  }

  async delete(sandboxId: SandboxId | string, options?: RequestOptions): Promise<SandboxState> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.deps.transport.request({
      method: "DELETE",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    if (resp.body.byteLength > 0) {
      const { data } = unwrapEnvelope(resp.body, "deleteSandbox");
      const rec = decodeSandboxRecord(data, "deleteSandbox.data");
      return rec.state;
    }
    return resp.status === 202 ? "deleting" : "deleted";
  }

  async setTimeout(
    sandboxId: SandboxId | string,
    timeoutSeconds?: number,
    options?: RequestOptions,
  ): Promise<SetTimeoutResult> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    if (timeoutSeconds !== undefined && timeoutSeconds > 86_400) {
      throw new ValidationError(`timeoutSeconds must be <= 86400, got ${timeoutSeconds}`);
    }
    const body = timeoutSeconds !== undefined ? { timeout: timeoutSeconds } : {};
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}/timeout`),
      headers: this.deps.authHeaders(),
      json: body,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeSetTimeoutResult(resp.body);
  }

  async pause(sandboxId: SandboxId | string, options?: RequestOptions): Promise<SandboxState> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}/pause`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    if (resp.body.byteLength > 0) {
      const { data } = unwrapEnvelope(resp.body, "pauseSandbox");
      return decodeSandboxRecord(data, "pauseSandbox.data").state;
    }
    return "pausing";
  }

  async resume(
    sandboxId: SandboxId | string,
    options?: ResumeSandboxOptions,
  ): Promise<SandboxState> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    if (options?.timeoutSeconds !== undefined) {
      assertPositiveInteger(options.timeoutSeconds, "timeoutSeconds", 1, 86_400);
    }
    const body =
      options?.timeoutSeconds !== undefined ? { timeout: options.timeoutSeconds } : {};
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}/resume`),
      headers: this.deps.authHeaders(),
      json: body,
      signal: options?.signal,
    });
    if (resp.body.byteLength > 0) {
      const { data } = unwrapEnvelope(resp.body, "resumeSandbox");
      return decodeSandboxRecord(data, "resumeSandbox.data").state;
    }
    return "resuming";
  }

  async updateEgressPolicy(
    sandboxId: SandboxId | string,
    policy: EgressAllowlist,
    options?: RequestOptions,
  ): Promise<EgressActionResult> {
    const encodedId = encodePathSegment(sandboxId, "sandboxId");
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/sandboxes/${encodedId}/actions`),
      headers: this.deps.authHeaders(),
      json: {
        action: "update_egress_policy",
        params: {
          allowed_hostnames: policy.allowedHostnames ?? [],
          allowed_cidrs: policy.allowedCidrs ?? [],
        },
      },
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeEgressActionResult(resp.body);
  }
}
