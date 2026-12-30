import {
  asBuildId,
  asDataPlaneToken,
  asExecutionId,
  asSandboxId,
  asSandboxKey,
  asSnapshotId,
  asTemplateFileId,
  asTemplateId,
  type SandboxKey,
} from "../core/brands.js";
import {
  asArray,
  asBoolean,
  asEnum,
  asNullableNumber,
  asNumber,
  asOptionalBoolean,
  asOptionalEnum,
  asOptionalNumber,
  asOptionalRecord,
  asOptionalString,
  asOptionalStringArray,
  asOptionalStringRecord,
  asRecord,
  asString,
  parseJsonBytes,
} from "../core/decode.js";
import { ProtocolError } from "../core/errors.js";
import {
  ARTIFACT_STATES,
  BUILD_SOURCE_TYPES,
  BUILD_STATUSES,
  BUILD_TRIGGERS,
  SANDBOX_CONTROL_STATES,
  SANDBOX_EXEC_STATUSES,
  SANDBOX_SHELL_STATUSES,
  SANDBOX_SNAPSHOT_STATUSES,
  type BuildLogEntry,
  type BuildLogPage,
  type DataPlaneConnection,
  type EffectiveResources,
  type EgressActionResult,
  type ExecutionData,
  type FileUploadEntry,
  type Page,
  type ProductCatalogItem,
  type QuotaUsage,
  type QuotaUsageItem,
  type SandboxDeletion,
  type SandboxEgressPolicy,
  type SandboxFailure,
  type SandboxLifecycle,
  type SandboxMutationResult,
  type SandboxPauseInfo,
  type SandboxRecord,
  type SandboxResources,
  type SetTimeoutResult,
  type ShellControlResult,
  type ShellLaunchResult,
  type SnapshotRecord,
  type TemplateBuildFailure,
  type TemplateBuildRecord,
  type TemplateFileRecord,
  type TemplateFileUpload,
  type TemplateMutationResult,
  type TemplateRecord,
} from "./types.js";

export function unwrapEnvelope(
  body: Uint8Array,
  context: string,
): { readonly data: unknown; readonly requestId: string | undefined } {
  const root = asRecord(parseJsonBytes(body, context), context);
  const requestId = asOptionalString(root["request_id"], `${context}.request_id`);
  if ("data" in root) {
    return { data: root["data"], requestId };
  }
  return { data: root, requestId };
}

export function decodePage<T>(
  body: Uint8Array,
  context: string,
  decodeItem: (item: unknown, path: string) => T,
): Page<T> {
  const root = asRecord(parseJsonBytes(body, context), context);
  const requestId = asOptionalString(root["request_id"], `${context}.request_id`);
  const rawItems = root["items"] === null || root["items"] === undefined
    ? []
    : asArray(root["items"], `${context}.items`);
  const items = rawItems.map((item, idx) => decodeItem(item, `${context}.items[${idx}]`));
  const total = asOptionalNumber(root["total"], `${context}.total`) ?? items.length;
  const page = asOptionalNumber(root["page"], `${context}.page`) ?? 1;
  const pageSize = asOptionalNumber(root["page_size"], `${context}.page_size`) ?? items.length;
  return { items, total, page, pageSize, requestId };
}

function decodeResources(raw: unknown, path: string): SandboxResources | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    vcpu: asNumber(rec["vcpu"], `${path}.vcpu`),
    memoryMb: asNumber(rec["memory_mb"], `${path}.memory_mb`),
    diskMb: asOptionalNumber(rec["disk_mb"], `${path}.disk_mb`),
  };
}

function decodeEffectiveResources(raw: unknown, path: string): EffectiveResources {
  const rec = asRecord(raw, path);
  return {
    cpuCount: asNumber(rec["cpu_count"], `${path}.cpu_count`),
    memoryMb: asNumber(rec["memory_mb"], `${path}.memory_mb`),
  };
}

function decodeFailure(raw: unknown, path: string): SandboxFailure | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    code: asString(rec["code"], `${path}.code`),
    message: asString(rec["message"], `${path}.message`),
    occurredAt: asOptionalString(rec["occurred_at"], `${path}.occurred_at`),
  };
}

function decodeDeletion(raw: unknown, path: string): SandboxDeletion | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    code: asString(rec["code"], `${path}.code`),
    initiator: asOptionalString(rec["initiator"], `${path}.initiator`),
    message: asOptionalString(rec["message"], `${path}.message`),
    requestedAt: asOptionalString(rec["requested_at"], `${path}.requested_at`),
    completedAt: asOptionalString(rec["completed_at"], `${path}.completed_at`),
  };
}

function decodeMutation(raw: unknown, path: string): SandboxMutationResult | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    action: asOptionalString(rec["action"], `${path}.action`),
    status: asString(rec["status"], `${path}.status`),
    errorCode: asOptionalString(rec["error_code"], `${path}.error_code`),
    message: asOptionalString(rec["message"], `${path}.message`),
    completedAt: asOptionalString(rec["completed_at"], `${path}.completed_at`),
  };
}

function decodeLifecycle(raw: unknown, path: string): SandboxLifecycle | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    autoResume: asOptionalBoolean(rec["auto_resume"], `${path}.auto_resume`),
    onTimeout: asOptionalString(rec["on_timeout"], `${path}.on_timeout`),
  };
}

function decodePauseInfo(raw: unknown, path: string): SandboxPauseInfo | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    code: asOptionalString(rec["code"], `${path}.code`),
    initiator: asOptionalString(rec["initiator"], `${path}.initiator`),
    message: asOptionalString(rec["message"], `${path}.message`),
    requestedAt: asOptionalString(rec["requested_at"], `${path}.requested_at`),
  };
}

function decodeEgress(raw: unknown, path: string): SandboxEgressPolicy | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    allowedHostnames: asOptionalStringArray(rec["allowed_hostnames"], `${path}.allowed_hostnames`),
    allowedCidrs: asOptionalStringArray(rec["allowed_cidrs"], `${path}.allowed_cidrs`),
  };
}

export function decodeSandboxRecord(raw: unknown, path: string): SandboxRecord {
  const rec = asRecord(raw, path);
  const id = asSandboxId(asString(rec["id"], `${path}.id`));
  const sandboxKeyRaw = asOptionalString(rec["sandbox_key"], `${path}.sandbox_key`);
  const templateIdRaw = asOptionalString(rec["template_id"], `${path}.template_id`);
  const snapshotIdRaw = asOptionalString(rec["snapshot_id"], `${path}.snapshot_id`);
  const state = asOptionalEnum(rec["state"], SANDBOX_CONTROL_STATES, `${path}.state`) ?? "provisioning";

  return {
    id,
    sandboxKey: sandboxKeyRaw && sandboxKeyRaw.length > 0 ? asSandboxKey(sandboxKeyRaw) : undefined,
    templateId: templateIdRaw && templateIdRaw.length > 0 ? asTemplateId(templateIdRaw) : undefined,
    snapshotId: snapshotIdRaw && snapshotIdRaw.length > 0 ? asSnapshotId(snapshotIdRaw) : undefined,
    idcName: asOptionalString(rec["idc_name"], `${path}.idc_name`),
    state,
    product: asOptionalString(rec["product"], `${path}.product`),
    productName: asOptionalString(rec["product_name"], `${path}.product_name`),
    domain: asOptionalString(rec["domain"], `${path}.domain`),
    resources: decodeResources(rec["resources"], `${path}.resources`),
    metadata: asOptionalStringRecord(rec["metadata"], `${path}.metadata`),
    latestOperation: decodeMutation(rec["latest_operation"], `${path}.latest_operation`),
    failure: decodeFailure(rec["failure"], `${path}.failure`),
    deletion: decodeDeletion(rec["deletion"], `${path}.deletion`),
    lifecycle: decodeLifecycle(rec["lifecycle"], `${path}.lifecycle`),
    pause: decodePauseInfo(rec["pause"], `${path}.pause`),
    egressControl: asOptionalBoolean(rec["egress_control"], `${path}.egress_control`),
    egress: decodeEgress(rec["egress"], `${path}.egress`),
    createdAt: asOptionalString(rec["created_at"], `${path}.created_at`),
    startedAt: asOptionalString(rec["started_at"], `${path}.started_at`),
    runningAt: asOptionalString(rec["running_at"], `${path}.running_at`),
    endAt: asOptionalString(rec["end_at"], `${path}.end_at`),
    endedAt: asOptionalString(rec["ended_at"], `${path}.ended_at`),
    pausedAt: asOptionalString(rec["paused_at"], `${path}.paused_at`),
    pausedExpireAt: asOptionalString(rec["paused_expire_at"], `${path}.paused_expire_at`),
  };
}

export function decodeCreateOrConnectResult(
  body: Uint8Array,
  context: string,
  urlBuilder: (key: SandboxKey, domain: string) => string,
): { readonly record: SandboxRecord; readonly connection: DataPlaneConnection } {
  const { data } = unwrapEnvelope(body, context);
  const rec = asRecord(data, `${context}.data`);
  const record = decodeSandboxRecord(rec, `${context}.data`);

  const sandboxKey = asSandboxKey(asString(rec["sandbox_key"], `${context}.data.sandbox_key`));
  const domain = asString(rec["domain"], `${context}.data.domain`);
  const accessToken = asDataPlaneToken(
    asString(rec["sandbox_access_token"], `${context}.data.sandbox_access_token`),
  );
  const trafficAccessToken =
    asOptionalString(rec["traffic_access_token"], `${context}.data.traffic_access_token`) ?? "";

  const connection: DataPlaneConnection = {
    sandboxKey,
    domain,
    dataPlaneUrl: urlBuilder(sandboxKey, domain).replace(/\/+$/, ""),
    accessToken,
    trafficAccessToken,
  };

  return { record, connection };
}

export function decodeSetTimeoutResult(body: Uint8Array): SetTimeoutResult {
  const { data, requestId } = unwrapEnvelope(body, "setSandboxTimeout");
  const rec = asRecord(data, "setSandboxTimeout.data");
  return {
    id: asSandboxId(asString(rec["id"], "setSandboxTimeout.data.id")),
    oldEndAt: asOptionalString(rec["old_end_at"], "setSandboxTimeout.data.old_end_at"),
    newEndAt: asOptionalString(rec["new_end_at"], "setSandboxTimeout.data.new_end_at"),
    requestId,
  };
}

export function decodeEgressActionResult(body: Uint8Array): EgressActionResult {
  const { data, requestId } = unwrapEnvelope(body, "executeSandboxAction");
  const rec = asRecord(data, "executeSandboxAction.data");
  const applied = asEnum(
    rec["applied"],
    ["immediate", "eventual"] as const,
    "executeSandboxAction.data.applied",
  );
  return {
    state: asOptionalEnum(rec["state"], SANDBOX_CONTROL_STATES, "executeSandboxAction.data.state"),
    applied,
    lastMutation: decodeMutation(rec["last_mutation"], "executeSandboxAction.data.last_mutation"),
    requestId,
  };
}

export function decodeExecution(body: Uint8Array, statusCode: number): ExecutionData {
  const rec = asRecord(parseJsonBytes(body, "sandboxExecution"), "sandboxExecution");
  const executionId = asExecutionId(asString(rec["execution_id"], "sandboxExecution.execution_id"));
  const sandboxIdRaw = asOptionalString(rec["sandbox_id"], "sandboxExecution.sandbox_id");
  const status = asEnum(rec["status"], SANDBOX_EXEC_STATUSES, "sandboxExecution.status");
  const requestId = asOptionalString(rec["request_id"], "sandboxExecution.request_id");
  const terminationReason = asOptionalString(
    rec["termination_reason"],
    "sandboxExecution.termination_reason",
  );
  const failureReason = asOptionalString(rec["failure_reason"], "sandboxExecution.failure_reason");
  const stdout = asOptionalString(rec["stdout"], "sandboxExecution.stdout") ?? "";
  const stderr = asOptionalString(rec["stderr"], "sandboxExecution.stderr") ?? "";
  const stdoutTruncated =
    asOptionalBoolean(rec["stdout_truncated"], "sandboxExecution.stdout_truncated") ?? false;
  const stderrTruncated =
    asOptionalBoolean(rec["stderr_truncated"], "sandboxExecution.stderr_truncated") ?? false;
  const startedAt = asOptionalString(rec["started_at"], "sandboxExecution.started_at");
  const completedAt = asOptionalString(rec["completed_at"], "sandboxExecution.completed_at");
  const exitCode = asNullableNumber(rec["exit_code"], "sandboxExecution.exit_code");
  const accepted = statusCode === 202;

  const base = {
    executionId,
    sandboxId: sandboxIdRaw && sandboxIdRaw.length > 0 ? asSandboxId(sandboxIdRaw) : undefined,
    requestId,
    terminationReason,
    failureReason,
    stdout,
    stderr,
    stdoutTruncated,
    stderrTruncated,
    startedAt,
    completedAt,
    accepted,
  };

  if (status === "succeeded") {
    if (exitCode === null) {
      throw new ProtocolError("Succeeded execution must include numeric exit_code");
    }
    return { ...base, status, exitCode };
  }
  if (status === "pending" || status === "running" || status === "cancelling") {
    return { ...base, status, exitCode: null };
  }
  return { ...base, status, exitCode };
}

export function decodeFileUploadEntries(body: Uint8Array): readonly FileUploadEntry[] {
  const parsed = parseJsonBytes(body, "uploadSandboxFile");
  const arr = Array.isArray(parsed)
    ? parsed
    : asArray(asRecord(parsed, "uploadSandboxFile")["files"] ?? [], "uploadSandboxFile.files");
  return arr.map((item, idx) => {
    const rec = asRecord(item, `uploadSandboxFile[${idx}]`);
    return {
      path: asString(rec["path"], `uploadSandboxFile[${idx}].path`),
      name: asString(rec["name"], `uploadSandboxFile[${idx}].name`),
      type: asEnum(rec["type"], ["file"] as const, `uploadSandboxFile[${idx}].type`),
    };
  });
}

export function decodeShellLaunch(body: Uint8Array, statusCode: number): ShellLaunchResult {
  const rec = asRecord(parseJsonBytes(body, "launchSandboxShell"), "launchSandboxShell");
  const keyRaw = asOptionalString(rec["sandbox_key"], "launchSandboxShell.sandbox_key");
  return {
    requestId: asOptionalString(rec["request_id"], "launchSandboxShell.request_id"),
    sandboxKey: keyRaw && keyRaw.length > 0 ? asSandboxKey(keyRaw) : undefined,
    status: asEnum(rec["status"], SANDBOX_SHELL_STATUSES, "launchSandboxShell.status"),
    connectUrl: asOptionalString(rec["connect_url"], "launchSandboxShell.connect_url"),
    code: asOptionalString(rec["code"], "launchSandboxShell.code"),
    accepted: statusCode === 202,
  };
}

export function decodeShellControl(body: Uint8Array): ShellControlResult {
  const rec = asRecord(parseJsonBytes(body, "controlSandboxShell"), "controlSandboxShell");
  const keyRaw = asOptionalString(rec["sandbox_key"], "controlSandboxShell.sandbox_key");
  return {
    requestId: asOptionalString(rec["request_id"], "controlSandboxShell.request_id"),
    sandboxKey: keyRaw && keyRaw.length > 0 ? asSandboxKey(keyRaw) : undefined,
    status: asEnum(rec["status"], SANDBOX_SHELL_STATUSES, "controlSandboxShell.status"),
  };
}

export function decodeSnapshotRecord(raw: unknown, path: string): SnapshotRecord {
  const rec = asRecord(raw, path);
  const idRaw = asOptionalString(rec["snapshot_id"], `${path}.snapshot_id`) ??
    asString(rec["id"], `${path}.id`);
  const sourceSandboxRaw = asOptionalString(rec["source_sandbox_id"], `${path}.source_sandbox_id`);
  const sourceTemplateRaw = asOptionalString(
    rec["source_template_id"],
    `${path}.source_template_id`,
  );
  const sourceBuildRaw = asOptionalString(rec["source_build_id"], `${path}.source_build_id`);

  return {
    id: asSnapshotId(idRaw),
    idcName: asOptionalString(rec["idc_name"], `${path}.idc_name`),
    name: asOptionalString(rec["name"], `${path}.name`) ?? "",
    status: asEnum(rec["status"], SANDBOX_SNAPSHOT_STATUSES, `${path}.status`),
    sourceSandboxId:
      sourceSandboxRaw && sourceSandboxRaw.length > 0 ? asSandboxId(sourceSandboxRaw) : undefined,
    sourceTemplateId:
      sourceTemplateRaw && sourceTemplateRaw.length > 0
        ? asTemplateId(sourceTemplateRaw)
        : undefined,
    sourceBuildId:
      sourceBuildRaw && sourceBuildRaw.length > 0 ? asBuildId(sourceBuildRaw) : undefined,
    vcpu: asOptionalNumber(rec["vcpu"], `${path}.vcpu`),
    ramMb: asOptionalNumber(rec["ram_mb"], `${path}.ram_mb`),
    diskSizeMb: asOptionalNumber(rec["disk_size_mb"], `${path}.disk_size_mb`),
    architecture: asOptionalString(rec["architecture"], `${path}.architecture`),
    product: asOptionalString(rec["product"], `${path}.product`),
    productName: asOptionalString(rec["product_name"], `${path}.product_name`),
    metadata: asOptionalStringRecord(rec["metadata"], `${path}.metadata`),
    failureCode: asOptionalString(rec["failure_code"], `${path}.failure_code`),
    statusReason: asOptionalString(rec["status_reason"], `${path}.status_reason`),
    readyAt: asOptionalString(rec["ready_at"], `${path}.ready_at`),
    createdAt: asOptionalString(rec["created_at"], `${path}.created_at`),
    updatedAt: asOptionalString(rec["updated_at"], `${path}.updated_at`),
  };
}

export function decodeTemplateRecord(raw: unknown, path: string): TemplateRecord {
  const rec = asRecord(raw, path);
  const currentBuildRaw = asOptionalString(rec["current_build_id"], `${path}.current_build_id`);
  const latestBuildRaw = asOptionalString(rec["latest_build_id"], `${path}.latest_build_id`);
  const resRaw = asOptionalRecord(rec["resources"], `${path}.resources`);

  return {
    id: asTemplateId(asString(rec["id"], `${path}.id`)),
    name: asString(rec["name"], `${path}.name`),
    idcName: asOptionalString(rec["idc_name"], `${path}.idc_name`),
    status: asOptionalString(rec["status"], `${path}.status`),
    failureCode: asOptionalString(rec["failure_code"], `${path}.failure_code`),
    statusReason: asOptionalString(rec["status_reason"], `${path}.status_reason`),
    sourceType: asOptionalEnum(rec["source_type"], BUILD_SOURCE_TYPES, `${path}.source_type`),
    product: asOptionalString(rec["product"], `${path}.product`),
    productName: asOptionalString(rec["product_name"], `${path}.product_name`),
    resources: resRaw ? decodeEffectiveResources(resRaw, `${path}.resources`) : undefined,
    labels: asOptionalStringRecord(rec["labels"], `${path}.labels`),
    currentBuildId:
      currentBuildRaw && currentBuildRaw.length > 0 ? asBuildId(currentBuildRaw) : undefined,
    latestBuildId:
      latestBuildRaw && latestBuildRaw.length > 0 ? asBuildId(latestBuildRaw) : undefined,
    latestBuildStatus: asOptionalEnum(
      rec["latest_build_status"],
      BUILD_STATUSES,
      `${path}.latest_build_status`,
    ),
    rebuildable: asOptionalBoolean(rec["rebuildable"], `${path}.rebuildable`),
    deletedAt: asOptionalString(rec["deleted_at"], `${path}.deleted_at`),
    createdAt: asOptionalString(rec["created_at"], `${path}.created_at`),
    updatedAt: asOptionalString(rec["updated_at"], `${path}.updated_at`),
  };
}

export function decodeTemplateMutation(body: Uint8Array, context: string): TemplateMutationResult {
  const { data, requestId } = unwrapEnvelope(body, context);
  const rec = asRecord(data, `${context}.data`);
  const buildIdRaw = asOptionalString(rec["build_id"], `${context}.data.build_id`);
  return {
    id: asTemplateId(asString(rec["id"], `${context}.data.id`)),
    buildId: buildIdRaw && buildIdRaw.length > 0 ? asBuildId(buildIdRaw) : undefined,
    status: asOptionalEnum(rec["status"], BUILD_STATUSES, `${context}.data.status`),
    requestId,
  };
}

function decodeBuildFailure(raw: unknown, path: string): TemplateBuildFailure | undefined {
  const rec = asOptionalRecord(raw, path);
  if (!rec) return undefined;
  return {
    code: asString(rec["code"], `${path}.code`),
    message: asString(rec["message"], `${path}.message`),
  };
}

export function decodeTemplateBuildRecord(raw: unknown, path: string): TemplateBuildRecord {
  const rec = asRecord(raw, path);
  const resRaw = asOptionalRecord(rec["resources"], `${path}.resources`);
  return {
    id: asBuildId(asString(rec["id"], `${path}.id`)),
    templateId: asTemplateId(asString(rec["template_id"], `${path}.template_id`)),
    trigger: asOptionalEnum(rec["trigger"], BUILD_TRIGGERS, `${path}.trigger`),
    status: asEnum(rec["status"], BUILD_STATUSES, `${path}.status`),
    artifactState: asOptionalEnum(rec["artifact_state"], ARTIFACT_STATES, `${path}.artifact_state`),
    sourceType: asOptionalEnum(rec["source_type"], BUILD_SOURCE_TYPES, `${path}.source_type`),
    product: asOptionalString(rec["product"], `${path}.product`),
    productName: asOptionalString(rec["product_name"], `${path}.product_name`),
    resources: resRaw ? decodeEffectiveResources(resRaw, `${path}.resources`) : undefined,
    commands: asOptionalStringArray(rec["commands"], `${path}.commands`),
    startCmd: asOptionalString(rec["start_cmd"], `${path}.start_cmd`),
    readyCmd: asOptionalString(rec["ready_cmd"], `${path}.ready_cmd`),
    buildTimeoutSec: asOptionalNumber(rec["build_timeout_sec"], `${path}.build_timeout_sec`),
    failure: decodeBuildFailure(rec["failure"], `${path}.failure`),
    createdAt: asOptionalString(rec["created_at"], `${path}.created_at`),
    startedAt: asOptionalString(rec["started_at"], `${path}.started_at`),
    finishedAt: asOptionalString(rec["finished_at"], `${path}.finished_at`),
  };
}

export function decodeBuildLogPage(body: Uint8Array): BuildLogPage {
  const { data, requestId } = unwrapEnvelope(body, "getTemplateBuildLogs");
  const rec = asRecord(data, "getTemplateBuildLogs.data");
  const rawEntries = rec["entries"] === null || rec["entries"] === undefined
    ? []
    : asArray(rec["entries"], "getTemplateBuildLogs.data.entries");
  const entries: BuildLogEntry[] = rawEntries.map((item, idx) => {
    const entry = asRecord(item, `getTemplateBuildLogs.data.entries[${idx}]`);
    return {
      offset: asNumber(entry["offset"], `getTemplateBuildLogs.data.entries[${idx}].offset`),
      level: asString(entry["level"], `getTemplateBuildLogs.data.entries[${idx}].level`),
      message: asString(entry["message"], `getTemplateBuildLogs.data.entries[${idx}].message`),
      timestamp: asOptionalString(
        entry["timestamp"],
        `getTemplateBuildLogs.data.entries[${idx}].timestamp`,
      ),
    };
  });
  return {
    entries,
    nextOffset: asNumber(rec["next_offset"], "getTemplateBuildLogs.data.next_offset"),
    hasMore: asBoolean(rec["has_more"], "getTemplateBuildLogs.data.has_more"),
    requestId,
  };
}

export function decodeTemplateFileUpload(body: Uint8Array): TemplateFileUpload {
  const { data } = unwrapEnvelope(body, "createTemplateFile");
  const rec = asRecord(data, "createTemplateFile.data");
  const uploadRec = asRecord(rec["upload"], "createTemplateFile.data.upload");
  return {
    id: asTemplateFileId(asString(rec["id"], "createTemplateFile.data.id")),
    state: asString(rec["state"], "createTemplateFile.data.state"),
    statusUrl: asOptionalString(rec["status_url"], "createTemplateFile.data.status_url"),
    upload: {
      method: asString(uploadRec["method"], "createTemplateFile.data.upload.method"),
      url: asString(uploadRec["url"], "createTemplateFile.data.upload.url"),
      headers: asOptionalStringRecord(
        uploadRec["headers"],
        "createTemplateFile.data.upload.headers",
      ),
    },
    expiresAt: asOptionalString(rec["expires_at"], "createTemplateFile.data.expires_at"),
  };
}

export function decodeTemplateFileRecord(body: Uint8Array): TemplateFileRecord {
  const { data } = unwrapEnvelope(body, "getTemplateFile");
  const rec = asRecord(data, "getTemplateFile.data");
  return {
    id: asTemplateFileId(asString(rec["id"], "getTemplateFile.data.id")),
    name: asOptionalString(rec["name"], "getTemplateFile.data.name"),
    state: asString(rec["state"], "getTemplateFile.data.state"),
    sizeBytes: asOptionalNumber(rec["size_bytes"], "getTemplateFile.data.size_bytes"),
    sha256: asOptionalString(rec["sha256"], "getTemplateFile.data.sha256"),
    expiresAt: asOptionalString(rec["expires_at"], "getTemplateFile.data.expires_at"),
    failureCode: asOptionalString(rec["failure_code"], "getTemplateFile.data.failure_code"),
    statusReason: asOptionalString(rec["status_reason"], "getTemplateFile.data.status_reason"),
  };
}

export function decodeProductCatalogList(body: Uint8Array): readonly ProductCatalogItem[] {
  const { data } = unwrapEnvelope(body, "listProductCatalog");
  const arr = asArray(data, "listProductCatalog.data");
  return arr.map((item, idx) => {
    const rec = asRecord(item, `listProductCatalog.data[${idx}]`);
    return {
      resourceType: asEnum(
        rec["resource_type"],
        ["sandbox"] as const,
        `listProductCatalog.data[${idx}].resource_type`,
      ),
      product: asString(rec["product"], `listProductCatalog.data[${idx}].product`),
      name: asString(rec["name"], `listProductCatalog.data[${idx}].name`),
      status: asEnum(
        rec["status"],
        ["active", "unavailable"] as const,
        `listProductCatalog.data[${idx}].status`,
      ),
      resources: decodeEffectiveResources(
        rec["resources"],
        `listProductCatalog.data[${idx}].resources`,
      ),
    };
  });
}

export function decodeQuotaUsage(body: Uint8Array): QuotaUsage {
  const { data, requestId } = unwrapEnvelope(body, "getQuotaUsage");
  const rec = asRecord(data, "getQuotaUsage.data");
  const rawItems = rec["items"] === null || rec["items"] === undefined
    ? []
    : asArray(rec["items"], "getQuotaUsage.data.items");
  const items: QuotaUsageItem[] = rawItems.map((item, idx) => {
    const entry = asRecord(item, `getQuotaUsage.data.items[${idx}]`);
    return {
      idcName: asOptionalString(entry["idc_name"], `getQuotaUsage.data.items[${idx}].idc_name`),
      resourceType: asString(
        entry["resource_type"],
        `getQuotaUsage.data.items[${idx}].resource_type`,
      ),
      quotaName: asString(entry["quota_name"], `getQuotaUsage.data.items[${idx}].quota_name`),
      quotaValue: asOptionalNumber(
        entry["quota_value"],
        `getQuotaUsage.data.items[${idx}].quota_value`,
      ),
      quota: asOptionalNumber(entry["quota"], `getQuotaUsage.data.items[${idx}].quota`),
      source: asOptionalString(entry["source"], `getQuotaUsage.data.items[${idx}].source`),
      used: asNumber(entry["used"], `getQuotaUsage.data.items[${idx}].used`),
    };
  });
  return {
    orgId: asString(rec["org_id"], "getQuotaUsage.data.org_id"),
    items,
    requestId,
  };
}
