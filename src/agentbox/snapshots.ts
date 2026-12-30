import { asAgentSlug, type AgentSlug, type SnapshotId } from "../core/brands.js";
import { asArray, asRecord, parseJsonBytes } from "../core/decode.js";
import { NotFoundError, TerminalStateError, ValidationError } from "../core/errors.js";
import type { PlaneClient } from "../core/plane.js";
import { pollUntil } from "../core/polling.js";
import { encodePathSegment } from "../core/validation.js";
import {
  decodeAgentBoxSnapshotDeletion,
  decodeAgentBoxSnapshotRecord,
} from "./decoders.js";
import type {
  AgentBoxRequestOptions,
  AgentBoxSnapshotDeletion,
  AgentBoxSnapshotRecord,
  AgentBoxWaitOptions,
} from "./types.js";

const DEFAULT_SNAPSHOT_WAIT_MS = 300_000;
const DEFAULT_SNAPSHOT_POLL_MS = 2_000;
const SNAPSHOT_FAILURE_STATUSES = new Set(["error", "deleting", "delete_failed"]);

export class AgentBoxSnapshot {
  private current: AgentBoxSnapshotRecord;
  private readonly collection: AgentBoxSnapshotCollection;

  constructor(collection: AgentBoxSnapshotCollection, record: AgentBoxSnapshotRecord) {
    this.collection = collection;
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
    const snapshots = await this.collection.listByAgent(this.current.agentSlug, options);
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
  private readonly plane: PlaneClient;

  constructor(plane: PlaneClient) {
    this.plane = plane;
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.plane.sleep;
  }

  get now(): (() => number) | undefined {
    return this.plane.now;
  }

  wrap(record: AgentBoxSnapshotRecord): AgentBoxSnapshot {
    return new AgentBoxSnapshot(this, record);
  }

  async listByAgent(
    slug: AgentSlug | string,
    options?: AgentBoxRequestOptions,
  ): Promise<readonly AgentBoxSnapshot[]> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const resp = await this.plane.request("GET", `/deployments/${encodedSlug}/snapshots`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const root = asRecord(parseJsonBytes(resp.body, "listSnapshots"), "listSnapshots");
    const arr =
      root["snapshots"] === undefined || root["snapshots"] === null
        ? []
        : asArray(root["snapshots"], "listSnapshots.snapshots");
    const brandSlug = asAgentSlug(slug);
    return arr.map((item, idx) =>
      this.wrap(decodeAgentBoxSnapshotRecord(item, `listSnapshots.snapshots[${idx}]`, brandSlug)),
    );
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
    const resp = await this.plane.request("PATCH", `/snapshots/${encodedId}`, {
      json: { name },
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const root = asRecord(parseJsonBytes(resp.body, "renameSnapshot"), "renameSnapshot");
    return this.wrap(
      decodeAgentBoxSnapshotRecord(root["snapshot"] ?? root, "renameSnapshot.snapshot"),
    );
  }

  async delete(
    snapshotId: SnapshotId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxSnapshotDeletion> {
    const encodedId = encodePathSegment(snapshotId, "snapshotId");
    const resp = await this.plane.request("DELETE", `/snapshots/${encodedId}`, {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeAgentBoxSnapshotDeletion(resp.body);
  }
}
