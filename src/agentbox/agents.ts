import { asAgentSlug, type AgentId, type AgentSlug, type BuildId } from "../core/brands.js";
import { asArray, asRecord, parseJsonBytes } from "../core/decode.js";
import { buildUrl, type QueryParams } from "../core/http.js";
import { assertPositiveInteger, encodePathSegment } from "../core/validation.js";
import type { AgentBoxDeps } from "./catalog.js";
import {
  decodeAgentBoxBuildLogPage,
  decodeAgentBoxPage,
  decodeAgentBoxSandboxRecord,
  decodeAgentBoxSnapshotRecord,
  decodeAgentBoxTemplateBuild,
  decodeAgentRecord,
} from "./decoders.js";
import { AgentBoxSandbox, type AgentBoxSandboxCollection } from "./sandboxes.js";
import type {
  AgentBoxSnapshot,
  AgentBoxSnapshotCollection,
  SnapshotListSource,
} from "./snapshots.js";
import type {
  AgentBoxBuildLogPage,
  AgentBoxBuildLogParams,
  AgentBoxPage,
  AgentBoxRequestOptions,
  AgentBoxTemplateBuild,
  AgentCreateInput,
  AgentRecord,
  AgentSandboxListParams,
  LaunchSandboxInput,
} from "./types.js";

const DEFAULT_BUILD_LOG_LIMIT = 100;

export class Agent {
  private current: AgentRecord;
  private readonly collection: AgentCollection;

  constructor(collection: AgentCollection, record: AgentRecord) {
    this.collection = collection;
    this.current = record;
  }

  get data(): AgentRecord {
    return this.current;
  }

  get id(): AgentId {
    return this.current.id;
  }

  get slug(): AgentSlug {
    return this.current.slug;
  }

  get title(): string {
    return this.current.title;
  }

  get idc(): string {
    return this.current.idc;
  }

  get runtime(): string {
    return this.current.runtime;
  }

  get generatedApiKey(): string {
    return this.current.generatedApiKey;
  }

  get launchable(): boolean {
    return this.current.launchable;
  }

  private mergePreservingKey(next: AgentRecord): void {
    // GET and PATCH never return generated_api_key; preserve the one-time key returned by Create.
    const preservedKey = next.generatedApiKey || this.current.generatedApiKey;
    this.current = { ...next, generatedApiKey: preservedKey };
  }

  async refresh(options?: AgentBoxRequestOptions): Promise<Agent> {
    const fresh = await this.collection.get(this.current.slug, options);
    this.mergePreservingKey(fresh.data);
    return this;
  }

  async update(
    patch: Readonly<Record<string, unknown>>,
    options?: AgentBoxRequestOptions,
  ): Promise<Agent> {
    const updated = await this.collection.update(this.current.slug, patch, options);
    this.mergePreservingKey(updated.data);
    return this;
  }

  async delete(options?: AgentBoxRequestOptions): Promise<void> {
    await this.collection.delete(this.current.slug, options);
  }

  async launch(input: LaunchSandboxInput = {}): Promise<AgentBoxSandbox> {
    const idcName = input.idcName || this.current.idc;
    return this.collection.sandboxes.launchInternal(
      this.current.slug,
      input,
      idcName,
      this.current.id,
    );
  }

  async listSandboxes(params?: AgentSandboxListParams): Promise<AgentBoxPage<AgentBoxSandbox>> {
    return this.collection.listSandboxes(this.current.slug, params);
  }

  async listBuilds(options?: AgentBoxRequestOptions): Promise<readonly AgentBoxTemplateBuild[]> {
    return this.collection.listBuilds(this.current.slug, options);
  }

  async getBuild(
    buildId: BuildId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxTemplateBuild> {
    return this.collection.getBuild(this.current.slug, buildId, options);
  }

  async buildLogs(
    buildId: BuildId | string,
    params?: AgentBoxBuildLogParams,
  ): Promise<AgentBoxBuildLogPage> {
    return this.collection.buildLogs(this.current.slug, buildId, params);
  }

  async listSnapshots(options?: AgentBoxRequestOptions): Promise<readonly AgentBoxSnapshot[]> {
    return this.collection.listSnapshots(this.current.slug, options);
  }
}

export class AgentCollection implements SnapshotListSource {
  private readonly deps: AgentBoxDeps;
  readonly sandboxes: AgentBoxSandboxCollection;
  private readonly snapshots: AgentBoxSnapshotCollection;

  constructor(
    deps: AgentBoxDeps,
    sandboxes: AgentBoxSandboxCollection,
    snapshots: AgentBoxSnapshotCollection,
  ) {
    this.deps = deps;
    this.sandboxes = sandboxes;
    this.snapshots = snapshots;
  }

  async create(input: AgentCreateInput): Promise<Agent> {
    const deploymentType =
      input.deploymentType ?? (input.runtime === "sandbox" ? "gmi-ce" : undefined);

    const body: Record<string, unknown> = {
      title: input.title,
      image_url: input.imageUrl,
    };
    if (input.idc !== undefined && input.idc.length > 0) body["idc"] = input.idc;
    if (input.env !== undefined) body["env"] = input.env;
    if (input.ports !== undefined) body["ports"] = input.ports;
    if (deploymentType !== undefined && deploymentType.length > 0) {
      body["deployment_type"] = deploymentType;
    }
    if (input.instanceType !== undefined && input.instanceType.length > 0) {
      body["instance_type"] = input.instanceType;
    }
    if (input.assignPublicIp !== undefined) body["assign_public_ip"] = input.assignPublicIp;
    if (input.imageCredential !== undefined) body["image_credential"] = input.imageCredential;
    if (input.shortDesc !== undefined && input.shortDesc.length > 0) {
      body["short_desc"] = input.shortDesc;
    }
    if (input.shareStorageMountPath !== undefined && input.shareStorageMountPath.length > 0) {
      body["share_storage_mount_path"] = input.shareStorageMountPath;
    }
    if (input.cloneSourceId !== undefined && input.cloneSourceId.length > 0) {
      body["clone_source_id"] = input.cloneSourceId;
    }
    if (input.runtime !== undefined && input.runtime.length > 0) body["runtime"] = input.runtime;
    if (input.startCmd !== undefined && input.startCmd.length > 0) {
      body["start_cmd"] = input.startCmd;
    }

    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, "/deployments"),
      headers: this.deps.authHeaders(),
      json: body,
      signal: input.signal,
    });
    return new Agent(this, decodeAgentRecord(parseJsonBytes(resp.body, "createAgent"), "createAgent"));
  }

  async list(params?: {
    readonly page?: number | undefined;
    readonly pageSize?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<AgentBoxPage<Agent>> {
    const page = params?.page ?? 1;
    const pageSize = params?.pageSize ?? 20;
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/deployments", { page, page_size: pageSize }),
      headers: this.deps.authHeaders(),
      signal: params?.signal,
    });
    const decoded = decodeAgentBoxPage(
      resp.body,
      "listAgents",
      page,
      pageSize,
      decodeAgentRecord,
    );
    return {
      ...decoded,
      items: decoded.items.map((r) => new Agent(this, r)),
    };
  }

  async get(slug: AgentSlug | string, options?: AgentBoxRequestOptions): Promise<Agent> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return new Agent(this, decodeAgentRecord(parseJsonBytes(resp.body, "getAgent"), "getAgent"));
  }

  async update(
    slug: AgentSlug | string,
    patch: Readonly<Record<string, unknown>>,
    options?: AgentBoxRequestOptions,
  ): Promise<Agent> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const resp = await this.deps.transport.request({
      method: "PATCH",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}`),
      headers: this.deps.authHeaders(),
      json: patch,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return new Agent(
      this,
      decodeAgentRecord(parseJsonBytes(resp.body, "updateAgent"), "updateAgent"),
    );
  }

  async delete(slug: AgentSlug | string, options?: AgentBoxRequestOptions): Promise<void> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    await this.deps.transport.request({
      method: "DELETE",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
  }

  async listSandboxes(
    slug: AgentSlug | string,
    params?: AgentSandboxListParams,
  ): Promise<AgentBoxPage<AgentBoxSandbox>> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const page = params?.page ?? 1;
    const pageSize = params?.pageSize ?? 20;
    const query: Record<string, string | number | undefined> = {
      page,
      page_size: pageSize,
    };
    if (params?.metadata) {
      for (const [k, v] of Object.entries(params.metadata)) {
        query[`metadata[${k}]`] = v;
      }
    }
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}/tasks`, query as QueryParams),
      headers: this.deps.authHeaders(),
      signal: params?.signal,
    });
    const decoded = decodeAgentBoxPage(
      resp.body,
      "listAgentSandboxes",
      page,
      pageSize,
      decodeAgentBoxSandboxRecord,
    );
    return {
      ...decoded,
      items: decoded.items.map((r) => new AgentBoxSandbox(this.sandboxes, r)),
    };
  }

  async listBuilds(
    slug: AgentSlug | string,
    options?: AgentBoxRequestOptions,
  ): Promise<readonly AgentBoxTemplateBuild[]> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}/builds`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const root = asRecord(parseJsonBytes(resp.body, "listBuilds"), "listBuilds");
    const arr = root["builds"] === undefined || root["builds"] === null
      ? []
      : asArray(root["builds"], "listBuilds.builds");
    return arr.map((item, idx) => decodeAgentBoxTemplateBuild(item, `listBuilds.builds[${idx}]`));
  }

  async getBuild(
    slug: AgentSlug | string,
    buildId: BuildId | string,
    options?: AgentBoxRequestOptions,
  ): Promise<AgentBoxTemplateBuild> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const encodedBuildId = encodePathSegment(buildId, "buildId");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}/builds/${encodedBuildId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeAgentBoxTemplateBuild(parseJsonBytes(resp.body, "getBuild"), "getBuild");
  }

  async buildLogs(
    slug: AgentSlug | string,
    buildId: BuildId | string,
    params?: AgentBoxBuildLogParams,
  ): Promise<AgentBoxBuildLogPage> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const encodedBuildId = encodePathSegment(buildId, "buildId");
    const limit = params?.limit ?? DEFAULT_BUILD_LOG_LIMIT;
    assertPositiveInteger(limit, "limit", 1, 100);
    const query: QueryParams = {
      offset: params?.offset ?? 0,
      limit,
      level: params?.level,
    };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(
        this.deps.baseUrl,
        `/deployments/${encodedSlug}/builds/${encodedBuildId}/logs`,
        query,
      ),
      headers: this.deps.authHeaders(),
      signal: params?.signal,
    });
    return decodeAgentBoxBuildLogPage(resp.body);
  }

  async listSnapshots(
    slug: AgentSlug | string,
    options?: AgentBoxRequestOptions,
  ): Promise<readonly AgentBoxSnapshot[]> {
    const encodedSlug = encodePathSegment(slug, "agentSlug");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/deployments/${encodedSlug}/snapshots`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const root = asRecord(parseJsonBytes(resp.body, "listSnapshots"), "listSnapshots");
    const arr = root["snapshots"] === undefined || root["snapshots"] === null
      ? []
      : asArray(root["snapshots"], "listSnapshots.snapshots");
    const brandSlug = asAgentSlug(slug);
    return arr.map((item, idx) =>
      this.snapshots.wrap(
        decodeAgentBoxSnapshotRecord(item, `listSnapshots.snapshots[${idx}]`, brandSlug),
      ),
    );
  }
}
