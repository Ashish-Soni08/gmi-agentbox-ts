import type { AgentSlug, SnapshotId } from "../core/brands.js";
import { NotFoundError, TerminalStateError, ValidationError } from "../core/errors.js";
import { buildUrl } from "../core/http.js";
import { pollUntil } from "../core/polling.js";
import { encodePathSegment } from "../core/validation.js";
import type { AgentBoxDeps } from "./catalog.js";
import {
  decodeAgentBoxSnapshotDeletion,
  decodeAgentBoxSnapshotRecord,
} from "./decoders.js";
import { asRecord, parseJsonBytes } from "../core/decode.js";
import type {
  AgentBoxRequestOptions,
  AgentBoxSnapshotDeletion,
  AgentBoxSnapshotRecord,
  AgentBoxWaitOptions,
} from "./types.js";

const DEFAULT_SNAPSHOT_WAIT_MS = 300_000;
const DEFAULT_SNAPSHOT_POLL_MS = 2_000;
const SNAPSHOT_FAILURE_STATUSES = new Set(["error", "deleting", "delete_failed"]);

export interface SnapshotListSource {
  listSnapshots(slug: AgentSlug | string, options?: AgentBoxRequestOptions): Promise<readonly AgentBoxSnapshot[]>;
}

export class AgentBoxSnapshot {
  private current: AgentBoxSnapshotRecord;
  private readonly collection: AgentBoxSnapshotCollection;
  private readonly listSource: SnapshotListSource;

  constructor(
    collection: AgentBoxSnapshotCollection,
    listSource: SnapshotListSource,
    record: AgentBoxSnapshotRecord,
  ) {
    this.collection = collection;
    this.listSource = listSource;
    this.current = record;
  }

  get data(): AgentBoxSnapshotRecord {
    return this.current;
  }

  get id(): SnapshotId {
    return this.current.id;
  }

  get name(): string {
    return this.current.name;
  }

  get status(): string {
    return this.current.status;
  }

  get agentSlug(): AgentSlug | undefined {
    return this.current.agentSlug;
  }

  async refresh(options?: AgentBoxRequestOptions): Promise<AgentBoxSnapshot> {
    if (!this.current.agentSlug) {
      throw new ValidationError(
        "Snapshot agentSlug is unknown; obtain the snapshot through Agent.listSnapshots() or Sandbox.createSnapshot()",
      );
    }
    const snapshots = await this.listSource.listSnapshots(this.current.agentSlug, options);
    const match = snapshots.find((s) => s.id === this.current.id);
    if (!match) {
      throw new NotFoundError({
        kind: "not_found",
        statusCode: 404,
        code: "snapshot_not_found",
        message: `Snapshot ${this.current.id} not found`,
      });
    }
    this.current = match.data;
    return this;
  }

  async waitUntilReady(options?: AgentBoxWaitOptions): Promise<AgentBoxSnapshot> {
    return pollUntil<AgentBoxSnapshot>({
      timeoutMs: options?.timeoutMs ?? DEFAULT_SNAPSHOT_WAIT_MS,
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
        if (SNAPSHOT_FAILURE_STATUSES.has(this.current.status)) {
          const reason =
            this.current.statusReason ||
            `Snapshot ${this.current.id} reached status "${this.current.status}"`;
          throw new TerminalStateError(reason, {
            state: this.current.status,
            statusReason: this.current.statusReason || undefined,
          });
        }
        return { done: false, state: this.current.status };
      },
    });
  }

  async rename(name: string, options?: AgentBoxRequestOptions): Promise<AgentBoxSnapshot> {
    const updated = await this.collection.rename(this.current.id, name, options);
    this.current = { ...updated.data, agentSlug: this.current.agentSlug };
    return this;
  }

  async delete(options?: AgentBoxRequestOptions): Promise<AgentBoxSnapshotDeletion> {
    const deletion = await this.collection.delete(this.current.id, options);
    if (deletion.status) {
      this.current = { ...this.current, status: deletion.status };
    }
    return deletion;
  }
}

export class AgentBoxSnapshotCollection {
  private readonly deps: AgentBoxDeps;
  private listSource: SnapshotListSource | undefined;

  constructor(deps: AgentBoxDeps) {
    this.deps = deps;
  }

  setListSource(source: SnapshotListSource): void {
    this.listSource = source;
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.deps.sleep;
  }

  get now(): (() => number) | undefined {
    return this.deps.now;
  }

  wrap(record: AgentBoxSnapshotRecord): AgentBoxSnapshot {
    if (!this.listSource) {
      throw new ValidationError("Snapshot list source not initialized");
    }
    return new AgentBoxSnapshot(this, this.listSource, record);
  }

  async rename(
    snapshotId: SnapshotId | string,
    name: string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSnapshot> {
    if (name.length === 0 || name.length > 255) {
      throw new ValidationError("Snapshot name must be between 1 and 255 characters");
    }
    const encodedId = encodePathSegment(snapshotId, "snapshotId");
    const resp = await this.deps.transport.request({
      method: "PATCH",
      url: buildUrl(this.deps.baseUrl, `/snapshots/${encodedId}`),
      headers: this.deps.authHeaders(),
      json: { name },
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const root = asRecord(parseJsonBytes(resp.body, "renameSnapshot"), "renameSnapshot");
    return this.wrap(decodeAgentBoxSnapshotRecord(root["snapshot"] ?? root, "renameSnapshot.snapshot"));
  }

  async delete(
    snapshotId: SnapshotId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSnapshotDeletion> {
    const encodedId = encodePathSegment(snapshotId, "snapshotId");
    const resp = await this.deps.transport.request({
      method: "DELETE",
      url: buildUrl(this.deps.baseUrl, `/snapshots/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeAgentBoxSnapshotDeletion(resp.body);
  }
}
