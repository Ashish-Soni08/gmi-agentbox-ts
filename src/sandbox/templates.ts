import type { BuildId, TemplateFileId, TemplateId } from "../core/brands.js";
import { assertNever, TerminalStateError, ValidationError } from "../core/errors.js";
import { buildUrl, type QueryParams } from "../core/http.js";
import { pollUntil } from "../core/polling.js";
import { assertPositiveInteger, encodePathSegment } from "../core/validation.js";
import {
  decodeBuildLogPage,
  decodePage,
  decodeTemplateBuildRecord,
  decodeTemplateFileRecord,
  decodeTemplateFileUpload,
  decodeTemplateMutation,
  decodeTemplateRecord,
  unwrapEnvelope,
} from "./decoders.js";
import type { ControlPlaneDeps } from "./snapshots.js";
import type {
  BuildDefinition,
  BuildLogPage,
  BuildLogParams,
  BuildStatus,
  CreateTemplateFileInput,
  CreateTemplateInput,
  ListTemplateBuildsInput,
  ListTemplatesInput,
  Page,
  RequestOptions,
  TemplateBuildRecord,
  TemplateFileRecord,
  TemplateFileUpload,
  TemplateMutationResult,
  TemplateRecord,
  UpdateTemplateInput,
  WaitOptions,
} from "./types.js";

const TEMPLATE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_TEMPLATE_WAIT_TIMEOUT_MS = 600_000;
const DEFAULT_TEMPLATE_POLL_MS = 2_000;
const DEFAULT_FILE_WAIT_TIMEOUT_MS = 120_000;

function serializeBuildDefinition(build: BuildDefinition): Record<string, unknown> {
  let source: Record<string, unknown>;
  switch (build.source.type) {
    case "image":
      source = {
        type: "image",
        image: build.source.image,
        ...(build.source.registryCredential
          ? {
              registry_credential: {
                username: build.source.registryCredential.username,
                password: build.source.registryCredential.password,
              },
            }
          : {}),
      };
      break;
    case "dockerfile":
      source = {
        type: "dockerfile",
        dockerfile: build.source.dockerfile,
      };
      break;
    case "template":
      source = {
        type: "template",
        template_id: build.source.templateId,
      };
      break;
    default:
      return assertNever(build.source);
  }

  const out: Record<string, unknown> = { source };
  if (build.defaultUser !== undefined) {
    out["default_user"] = {
      username: build.defaultUser.username,
      ...(build.defaultUser.uid !== undefined ? { uid: build.defaultUser.uid } : {}),
    };
  }
  if (build.commands !== undefined) {
    out["commands"] = build.commands;
  }
  if (build.envs !== undefined) {
    out["envs"] = build.envs;
  }
  if (build.buildTimeoutSec !== undefined) {
    out["build_timeout_sec"] = build.buildTimeoutSec;
  }
  if (build.startCmd !== undefined) {
    out["start_cmd"] = build.startCmd;
  }
  if (build.readyCmd !== undefined) {
    out["ready_cmd"] = build.readyCmd;
  }
  if (build.fileContext !== undefined) {
    out["file_context"] = {
      file_id: build.fileContext.fileId,
      ...(build.fileContext.destination !== undefined
        ? { destination: build.fileContext.destination }
        : {}),
    };
  }
  return out;
}

export class TemplateFilesCollection {
  private readonly deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
  }

  async initUpload(
    templateId: TemplateId | string,
    input: CreateTemplateFileInput,
  ): Promise<TemplateFileUpload> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedTemplateId}/files`),
      headers: this.deps.authHeaders(),
      json: {
        name: input.name,
        content_type: input.contentType ?? "application/gzip",
        sha256: input.sha256,
        size_bytes: input.sizeBytes,
      },
      signal: input.signal,
    });
    return decodeTemplateFileUpload(resp.body);
  }

  async get(
    templateId: TemplateId | string,
    fileId: TemplateFileId | string,
    options?: RequestOptions,
  ): Promise<TemplateFileRecord> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const encodedFileId = encodePathSegment(fileId, "fileId");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedTemplateId}/files/${encodedFileId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeTemplateFileRecord(resp.body);
  }

  async waitUntilReady(
    templateId: TemplateId | string,
    fileId: TemplateFileId | string,
    options?: WaitOptions,
  ): Promise<TemplateFileRecord> {
    return pollUntil<TemplateFileRecord>({
      timeoutMs: options?.timeoutMs ?? DEFAULT_FILE_WAIT_TIMEOUT_MS,
      pollIntervalMs: options?.pollIntervalMs ?? 1_000,
      resource: `template file ${fileId}`,
      signal: options?.signal,
      sleep: this.deps.sleep,
      now: this.deps.now,
      check: async () => {
        const record = await this.get(templateId, fileId, { signal: options?.signal });
        if (record.state === "ready") {
          return { done: true, value: record };
        }
        if (record.state === "error" || record.state === "failed" || record.state === "expired") {
          throw new TerminalStateError(
            record.statusReason ?? `Template file ${fileId} reached terminal state "${record.state}"`,
            { state: record.state, statusReason: record.statusReason },
          );
        }
        return { done: false, state: record.state };
      },
    });
  }
}

export class TemplateBuildsCollection {
  private readonly deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
  }

  async create(
    templateId: TemplateId | string,
    build: BuildDefinition,
    options?: RequestOptions,
  ): Promise<TemplateBuildRecord> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedTemplateId}/builds`),
      headers: this.deps.authHeaders(),
      json: serializeBuildDefinition(build),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "createTemplateBuild");
    return decodeTemplateBuildRecord(data, "createTemplateBuild.data");
  }

  async start(
    templateId: TemplateId | string,
    buildId: BuildId | string,
    build: BuildDefinition,
    options?: RequestOptions,
  ): Promise<TemplateBuildRecord> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const encodedBuildId = encodePathSegment(buildId, "buildId");
    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedTemplateId}/builds/${encodedBuildId}`),
      headers: this.deps.authHeaders(),
      json: serializeBuildDefinition(build),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "startTemplateBuild");
    return decodeTemplateBuildRecord(data, "startTemplateBuild.data");
  }

  async list(
    templateId: TemplateId | string,
    input?: ListTemplateBuildsInput,
  ): Promise<Page<TemplateBuildRecord>> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const query: QueryParams = {
      page: input?.page,
      page_size: input?.pageSize,
    };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedTemplateId}/builds`, query),
      headers: this.deps.authHeaders(),
      signal: input?.signal,
    });
    return decodePage(resp.body, "listTemplateBuilds", decodeTemplateBuildRecord);
  }

  async get(
    templateId: TemplateId | string,
    buildId: BuildId | string,
    options?: RequestOptions,
  ): Promise<TemplateBuildRecord> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const encodedBuildId = encodePathSegment(buildId, "buildId");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedTemplateId}/builds/${encodedBuildId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "getTemplateBuild");
    return decodeTemplateBuildRecord(data, "getTemplateBuild.data");
  }

  async logs(
    templateId: TemplateId | string,
    buildId: BuildId | string,
    params?: BuildLogParams,
  ): Promise<BuildLogPage> {
    const encodedTemplateId = encodePathSegment(templateId, "templateId");
    const encodedBuildId = encodePathSegment(buildId, "buildId");
    if (params?.limit !== undefined) {
      assertPositiveInteger(params.limit, "limit", 1, 100);
    }
    const query: QueryParams = {
      offset: params?.offset,
      limit: params?.limit,
      level: params?.level,
    };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(
        this.deps.baseUrl,
        `/templates/${encodedTemplateId}/builds/${encodedBuildId}/logs`,
        query,
      ),
      headers: this.deps.authHeaders(),
      signal: params?.signal,
    });
    return decodeBuildLogPage(resp.body);
  }
}

export class Template {
  private current: TemplateRecord;
  private readonly collection: TemplateCollection;

  constructor(collection: TemplateCollection, record: TemplateRecord) {
    this.collection = collection;
    this.current = record;
  }

  get data(): TemplateRecord {
    return this.current;
  }

  get id(): TemplateId {
    return this.current.id;
  }

  get name(): string {
    return this.current.name;
  }

  get latestBuildId(): BuildId | undefined {
    return this.current.latestBuildId;
  }

  get latestBuildStatus(): BuildStatus | undefined {
    return this.current.latestBuildStatus;
  }

  async refresh(options?: RequestOptions): Promise<Template> {
    const fresh = await this.collection.get(this.current.id, options);
    this.current = fresh.data;
    return this;
  }

  async waitUntilReady(options?: WaitOptions): Promise<Template> {
    return pollUntil<Template>({
      timeoutMs: options?.timeoutMs ?? DEFAULT_TEMPLATE_WAIT_TIMEOUT_MS,
      pollIntervalMs: options?.pollIntervalMs ?? DEFAULT_TEMPLATE_POLL_MS,
      resource: `template ${this.current.id}`,
      signal: options?.signal,
      sleep: this.collection.sleep,
      now: this.collection.now,
      check: async () => {
        await this.refresh({ signal: options?.signal });
        if (this.current.latestBuildStatus === "ready") {
          return { done: true, value: this };
        }
        if (this.current.latestBuildStatus === "error" || this.current.status === "error") {
          throw new TerminalStateError(
            this.current.statusReason ?? `Template ${this.current.id} build failed`,
            {
              state: this.current.latestBuildStatus ?? this.current.status ?? "error",
              statusReason: this.current.statusReason,
            },
          );
        }
        return { done: false, state: this.current.latestBuildStatus ?? this.current.status };
      },
    });
  }

  async update(patch: UpdateTemplateInput): Promise<Template> {
    const updated = await this.collection.update(this.current.id, patch);
    this.current = updated.data;
    return this;
  }

  async delete(options?: RequestOptions): Promise<void> {
    await this.collection.delete(this.current.id, options);
  }

  async builds(input?: ListTemplateBuildsInput): Promise<Page<TemplateBuildRecord>> {
    return this.collection.builds.list(this.current.id, input);
  }

  async build(buildId: BuildId | string, options?: RequestOptions): Promise<TemplateBuildRecord> {
    return this.collection.builds.get(this.current.id, buildId, options);
  }

  async buildLogs(buildId: BuildId | string, params?: BuildLogParams): Promise<BuildLogPage> {
    return this.collection.builds.logs(this.current.id, buildId, params);
  }
}

export class TemplateCollection {
  private readonly deps: ControlPlaneDeps;
  readonly builds: TemplateBuildsCollection;
  readonly files: TemplateFilesCollection;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
    this.builds = new TemplateBuildsCollection(deps);
    this.files = new TemplateFilesCollection(deps);
  }

  get sleep(): ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined {
    return this.deps.sleep;
  }

  get now(): (() => number) | undefined {
    return this.deps.now;
  }

  async create(input: CreateTemplateInput): Promise<TemplateMutationResult> {
    if (!TEMPLATE_NAME_RE.test(input.name)) {
      throw new ValidationError(
        `Template name "${input.name}" must match ${TEMPLATE_NAME_RE.source}`,
      );
    }
    if (input.idempotencyKey.trim().length === 0) {
      throw new ValidationError("idempotencyKey is required for templates.create");
    }

    const idcName = input.idcName ?? this.deps.defaultIdcName;
    const body: Record<string, unknown> = {
      name: input.name,
      resources: {
        type: input.resources.type,
        product: input.resources.product,
      },
    };
    if (idcName !== undefined && idcName.length > 0) {
      body["idc_name"] = idcName;
    }
    if (input.description !== undefined) {
      body["description"] = input.description;
    }
    if (input.labels !== undefined) {
      body["labels"] = input.labels;
    }
    if (input.build !== undefined) {
      body["build"] = serializeBuildDefinition(input.build);
    }

    const resp = await this.deps.transport.request({
      method: "POST",
      url: buildUrl(this.deps.baseUrl, "/templates"),
      headers: this.deps.authHeaders(),
      json: body,
      idempotencyKey: input.idempotencyKey,
      signal: input.signal,
    });
    return decodeTemplateMutation(resp.body, "createTemplate");
  }

  async list(input?: ListTemplatesInput): Promise<Page<Template>> {
    const query: QueryParams = {
      idc_name: input?.idcName,
      name: input?.name,
      page: input?.page,
      page_size: input?.pageSize,
    };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/templates", query),
      headers: this.deps.authHeaders(),
      signal: input?.signal,
    });
    const page = decodePage(resp.body, "listTemplates", decodeTemplateRecord);
    return {
      ...page,
      items: page.items.map((record) => new Template(this, record)),
    };
  }

  async get(templateId: TemplateId | string, options?: RequestOptions): Promise<Template> {
    const encodedId = encodePathSegment(templateId, "templateId");
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "getTemplate");
    return new Template(this, decodeTemplateRecord(data, "getTemplate.data"));
  }

  async update(templateId: TemplateId | string, patch: UpdateTemplateInput): Promise<Template> {
    const encodedId = encodePathSegment(templateId, "templateId");
    if (patch.name !== undefined && !TEMPLATE_NAME_RE.test(patch.name)) {
      throw new ValidationError(
        `Template name "${patch.name}" must match ${TEMPLATE_NAME_RE.source}`,
      );
    }
    const body: Record<string, unknown> = {};
    if (patch.name !== undefined) {
      body["name"] = patch.name;
    }
    if (patch.description !== undefined) {
      body["description"] = patch.description;
    }
    if (patch.labels !== undefined) {
      body["labels"] = patch.labels;
    }

    const resp = await this.deps.transport.request({
      method: "PATCH",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedId}`),
      headers: this.deps.authHeaders(),
      json: body,
      signal: patch.signal,
    });
    const { data } = unwrapEnvelope(resp.body, "updateTemplate");
    return new Template(this, decodeTemplateRecord(data, "updateTemplate.data"));
  }

  async delete(templateId: TemplateId | string, options?: RequestOptions): Promise<void> {
    const encodedId = encodePathSegment(templateId, "templateId");
    await this.deps.transport.request({
      method: "DELETE",
      url: buildUrl(this.deps.baseUrl, `/templates/${encodedId}`),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
  }
}
