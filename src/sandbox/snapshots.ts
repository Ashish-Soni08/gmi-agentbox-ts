import type { SandboxId, SnapshotId } from "../core/brands.js";
import { TerminalStateError } from "../core/errors.js";
import { buildUrl, type HttpTransport, type QueryParams } from "../core/http.js";
import { pollUntil } from "../core/polling.js";
import { encodePathSegment, validateMetadata } from "../core/validation.js";
import { decodePage, decodeSnapshotRecord, unwrapEnvelope } from "./decoders.js";
import type {
  CreateSnapshotInput,
  ListSnapshotsInput,
  Page,
  RequestOptions,
  SandboxSnapshotStatus,
  SnapshotRecord,
  UpdateSnapshotInput,
  WaitOptions,
} from "./types.js";

const DEFAULT_SNAPSHOT_WAIT_TIMEOUT_MS = 300_000;
const DEFAULT_SNAPSHOT_POLL_MS = 2_000;

const SNAPSHOT_FAILURE_STATES: ReadonlySet<SandboxSnapshotStatus> = new Set([
  "error",
  "deleting",
  "delete_failed",
]);

export const SANDBOX_V2_METADATA_LIMITS = {
  maxKeys: 64,
  maxKeyBytes: 128,
  maxValueBytes: 1024,
} as const;

export interface ControlPlaneDeps {
  readonly transport: HttpTransport;
  readonly baseUrl: string;
  readonly authHeaders: () => Record<string, string>;
  readonly defaultIdcName: string | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

export class Snapshot {
  private current: SnapshotRecord;
  private readonly collection: SnapshotCollection;

  constructor(collection: SnapshotCollection, record: SnapshotRecord) {
    this.collection = collection;
    this.current = record;
  }

  get data(): SnapshotRecord {
    return this.current;
  }

  get id(): SnapshotId {
    return this.current.id;
  }

  get name(): string {
    return this.current.name;
  }

  get status(): SandboxSnapshotStatus {
    return this.current.status;
  }

  get sourceSandboxId(): SandboxId | undefined {
    return this.current.sourceSandboxId;
  }

  get idcName(): string | undefined {
    return this.current.idcName;
  }

  get metadata(): Readonly<Record<string, string>> {
    return this.current.metadata;
  }

  async refresh(options?: RequestOptions): Promise<Snapshot> {
    const fresh = await this.collection.get(this.current.id, options);
    this.current = fresh.data;
    return this;
  }

  async waitUntilReady(options?: WaitOptions): Promise<Snapshot> {
    return pollUntil<Snapshot>({
      timeoutMs: options?.timeoutMs ?? DEFAULT_SNAPSHOT_WAIT_TIMEOUT_MS,
      pollIntervalMs: options?.pollIntervalMs ?? DEFAULT_SNAPSHOT_POLL_MS,
      resource: `snapshot ${this.current.id}`,
      signal: options?.signal,
      sleep: this.collection.sleep,
      now: this.collection.now,
      check: async () => {
        await this.refresh({ signal: options?.signal });
        if (this.current.status === "ready") {
          return { done: true, value: this };
        }
        if (SNAPSHOT_FAILURE_STATES.has(this.current.status)) {
          const reason =
            this.current.statusReason ??
            `Snapshot ${this.current.id} entered terminal state "${this.current.status}"`;
          throw new TerminalStateError(reason, {
            state: this.current.status,
            statusReason: this.current.statusReason,
          });
        }
        return { done: false, state: this.current.status };
      },
    });
  }

  async update(patch: UpdateSnapshotInput): Promise<Snapshot> {
    const updated = await this.collection.update(this.current.id, patch);
    this.current = updated.data;
    return this;
  }

  async delete(options?: RequestOptions): Promise<void> {
    await this.collection.delete(this.current.id, options);
    this.current = { ...this.current, status: "deleting" };
  }
}

export class SnapshotCollection {
  private readonly deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.deps.sleep;
  }

  get now(): (() => number) | undefined {
    return this.deps.now;
  }

  async create(input: CreateSnapshotInput): Promise<Snapshot> {
    if (input.metadata !== undefined) {
      validateMetadata(input.metadata, SANDBOX_V2_METADATA_LIMITS);
    }
    const body: Record<string, unknown> = {
      sandbox_id: input.sandboxId,
    };
    if (input.name !== undefined) {
      body["name"] = input.name;
    }
    if (input.metadata !== undefined) {
      body["metadata"] = input.metadata;
    }

    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, "/snapshots"),
      headers: this.deps.authHeaders(),
      json: body,
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
    });

    const { data } = unwrapEnvelope(resp.body, "createSandboxSnapshot");
    return new Snapshot(this, decodeSnapshotRecord(data, "createSandboxSnapshot.data"));
  }

  async list(input?: ListSnapshotsInput): Promise<Page<Snapshot>> {
    const query: QueryParams = {
      source_sandbox_id: input?.sourceSandboxId,
      name: input?.name,
      status: input?.status,
      page: input?.page,
      page_size: input?.pageSize,
    };

    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/snapshots", query),
      headers: this.deps.authHeaders(),
      signal: input?.signal,
    });

    const page = decodePage(resp.body, "listSandboxSnapshots", decodeSnapshotRecord);
    return {
      ...page,
      items: page.items.map((record) => new Snapshot(this, record)),
    };
  }

  async get(snapshotId: SnapshotId | string, options?: RequestOptions): Promise<Snapshot> {
    const encodedId = encodePathSegment(snapshotId, "snapshotId");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/snapshots/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "getSandboxSnapshot");
    return new Snapshot(this, decodeSnapshotRecord(data, "getSandboxSnapshot.data"));
  }

  async update(snapshotId: SnapshotId | string, patch: UpdateSnapshotInput): Promise<Snapshot> {
    const encodedId = encodePathSegment(snapshotId, "snapshotId");
    if (patch.metadata !== undefined) {
      validateMetadata(patch.metadata, SANDBOX_V2_METADATA_LIMITS);
    }
    const body: Record<string, unknown> = {};
    if (patch.name !== undefined) {
      body["name"] = patch.name;
    }
    if (patch.metadata !== undefined) {
      body["metadata"] = patch.metadata;
    }

    const resp = await this.deps.transport.request({
      method: "PATCH",
      url: buildUrl(this.deps.baseUrl, `/snapshots/${encodedId}`),
      headers: this.deps.authHeaders(),
      json: body,
      signal: patch.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "updateSandboxSnapshot");
    return new Snapshot(this, decodeSnapshotRecord(data, "updateSandboxSnapshot.data"));
  }

  async delete(snapshotId: SnapshotId | string, options?: RequestOptions): Promise<void> {
    const encodedId = encodePathSegment(snapshotId, "snapshotId");
    await this.deps.transport.request({
      method: "DELETE",
      url: buildUrl(this.deps.baseUrl, `/snapshots/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
  }
}
