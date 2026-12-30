import {
  asAgentId,
  asAgentSlug,
  asBuildId,
  asExecutionId,
  asSandboxId,
  asSnapshotId,
  type AgentSlug,
} from "../core/brands.js";
import {
  asArray,
  asBoolean,
  asNullableNumber,
  asNumber,
  asOptionalBoolean,
  asOptionalNumber,
  asOptionalRecord,
  asOptionalString,
  asOptionalStringRecord,
  asRecord,
  asString,
  asStringArray,
  parseJsonBytes,
} from "../core/decode.js";
import type {
  AgentBoxBuildLogEntry,
  AgentBoxBuildLogPage,
  AgentBoxExecution,
  AgentBoxPage,
  AgentBoxProduct,
  AgentBoxSandboxExpiry,
  AgentBoxSandboxPause,
  AgentBoxSandboxRecord,
  AgentBoxSandboxResume,
  AgentBoxSnapshotDeletion,
  AgentBoxSnapshotRecord,
  AgentBoxTemplateBuild,
  AgentRecord,
  Eligibility,
  Idc,
} from "./types.js";

export function decodeEligibility(body: Uint8Array): Eligibility {
  const rec = asRecord(parseJsonBytes(body, "eligibility"), "eligibility");
  const eligible = asOptionalBoolean(rec["eligible"], "eligibility.eligible") ?? false;
  const dcRaw = rec["dataCenters"] ?? rec["data_centers"];
  const dataCenters = dcRaw !== undefined && dcRaw !== null
    ? asStringArray(dcRaw, "eligibility.dataCenters")
    : [];
  return { eligible, dataCenters, raw: rec };
}

export function decodeIdcList(body: Uint8Array): readonly Idc[] {
  const rec = asRecord(parseJsonBytes(body, "listIdcs"), "listIdcs");
  const arr = rec["idcs"] === undefined || rec["idcs"] === null
    ? []
    : asArray(rec["idcs"], "listIdcs.idcs");
  return arr.map((item, idx) => {
    const r = asRecord(item, `listIdcs.idcs[${idx}]`);
    const idcId =
      asOptionalString(r["idcId"], `listIdcs.idcs[${idx}].idcId`) ??
      asOptionalString(r["idc_id"], `listIdcs.idcs[${idx}].idc_id`) ??
      "";
    const name = asOptionalString(r["name"], `listIdcs.idcs[${idx}].name`) ?? "";
    return { idcId, name, raw: r };
  });
}

export function decodeProductList(body: Uint8Array): readonly AgentBoxProduct[] {
  const rec = asRecord(parseJsonBytes(body, "listProducts"), "listProducts");
  const arr = rec["products"] === undefined || rec["products"] === null
    ? []
    : asArray(rec["products"], "listProducts.products");
  return arr.map((item, idx) => {
    const r = asRecord(item, `listProducts.products[${idx}]`);
    const instanceType =
      asOptionalString(r["instanceType"], `listProducts.products[${idx}].instanceType`) ??
      asOptionalString(r["instance_type"], `listProducts.products[${idx}].instance_type`) ??
      "";
    const price = asOptionalNumber(r["price"], `listProducts.products[${idx}].price`) ?? 0;
    return { instanceType, price, raw: r };
  });
}

export function decodeAgentRecord(raw: unknown, path: string): AgentRecord {
  const rec = asRecord(raw, path);
  const idRaw = asString(rec["id"], `${path}.id`);
  const slugRaw = asString(rec["slug"], `${path}.slug`);
  const envRaw = rec["env"];
  const env = Array.isArray(envRaw) ? envRaw : [];
  const missing = asOptionalBoolean(
    rec["upstream_template_missing"],
    `${path}.upstream_template_missing`,
  ) ?? false;

  return {
    id: asAgentId(idRaw),
    slug: asAgentSlug(slugRaw),
    title: asOptionalString(rec["title"], `${path}.title`) ?? "",
    idc: asOptionalString(rec["idc"], `${path}.idc`) ?? "",
    imageUrl: asOptionalString(rec["image_url"], `${path}.image_url`) ?? "",
    runtime: asOptionalString(rec["runtime"], `${path}.runtime`) ?? "",
    templateBuildStatus:
      asOptionalString(rec["template_build_status"], `${path}.template_build_status`) ?? "",
    templateBuildError:
      asOptionalString(rec["template_build_error"], `${path}.template_build_error`) ?? "",
    env,
    revision: asOptionalNumber(rec["revision"], `${path}.revision`) ?? 0,
    generatedApiKey: asOptionalString(rec["generated_api_key"], `${path}.generated_api_key`) ?? "",
    launchable: !missing,
    raw: rec,
  };
}

export function decodeAgentBoxPage<T>(
  body: Uint8Array,
  context: string,
  defaultPage: number,
  defaultPageSize: number,
  decodeItem: (item: unknown, path: string) => T,
): AgentBoxPage<T> {
  const rec = asRecord(parseJsonBytes(body, context), context);
  const rawItems = rec["items"] === undefined || rec["items"] === null
    ? []
    : asArray(rec["items"], `${context}.items`);
  const items = rawItems.map((item, idx) => decodeItem(item, `${context}.items[${idx}]`));
  const total = asOptionalNumber(rec["total"], `${context}.total`) ?? items.length;
  const page = asOptionalNumber(rec["page"], `${context}.page`) || defaultPage;
  const pageSize = asOptionalNumber(rec["page_size"], `${context}.page_size`) || defaultPageSize;
  return { items, total, page, pageSize };
}

export function decodeAgentBoxTemplateBuild(raw: unknown, path: string): AgentBoxTemplateBuild {
  const rec = asRecord(raw, path);
  const failRec = asOptionalRecord(rec["failure"], `${path}.failure`);
  return {
    id: asBuildId(asString(rec["id"], `${path}.id`)),
    templateId: asOptionalString(rec["template_id"], `${path}.template_id`) ?? "",
    status: asString(rec["status"], `${path}.status`),
    trigger: asOptionalString(rec["trigger"], `${path}.trigger`) ?? "",
    sourceType: asOptionalString(rec["source_type"], `${path}.source_type`) ?? "",
    artifactState: asOptionalString(rec["artifact_state"], `${path}.artifact_state`) ?? "",
    createdAt: asOptionalString(rec["created_at"], `${path}.created_at`) ?? "",
    startedAt: asOptionalString(rec["started_at"], `${path}.started_at`),
    finishedAt: asOptionalString(rec["finished_at"], `${path}.finished_at`),
    failure: failRec
      ? {
          code: asString(failRec["code"], `${path}.failure.code`),
          message: asString(failRec["message"], `${path}.failure.message`),
        }
      : undefined,
  };
}

export function decodeAgentBoxBuildLogPage(body: Uint8Array): AgentBoxBuildLogPage {
  const rec = asRecord(parseJsonBytes(body, "buildLogs"), "buildLogs");
  const rawEntries = rec["entries"] === undefined || rec["entries"] === null
    ? []
    : asArray(rec["entries"], "buildLogs.entries");
  const entries: AgentBoxBuildLogEntry[] = rawEntries.map((item, idx) => {
    const r = asRecord(item, `buildLogs.entries[${idx}]`);
    return {
      offset: asNumber(r["offset"], `buildLogs.entries[${idx}].offset`),
      level: asString(r["level"], `buildLogs.entries[${idx}].level`),
      message: asString(r["message"], `buildLogs.entries[${idx}].message`),
      timestamp: asOptionalString(r["timestamp"], `buildLogs.entries[${idx}].timestamp`),
    };
  });
  return {
    entries,
    nextOffset: asNumber(rec["next_offset"], "buildLogs.next_offset"),
    hasMore: asBoolean(rec["has_more"], "buildLogs.has_more"),
  };
}

export function decodeAgentBoxSandboxRecord(raw: unknown, path: string): AgentBoxSandboxRecord {
  const rec = asRecord(raw, path);
  const idRaw = asString(rec["id"], `${path}.id`);
  const status =
    asOptionalString(rec["task_status"], `${path}.task_status`) ??
    asOptionalString(rec["status"], `${path}.status`) ??
    "";
  const agentIdRaw = asOptionalString(rec["deployment_id"], `${path}.deployment_id`);
  const agentSlugRaw = asOptionalString(rec["deployment_slug"], `${path}.deployment_slug`);
  const sourceSnapRaw = asOptionalString(rec["source_snapshot_id"], `${path}.source_snapshot_id`);
  const pauseRec = asOptionalRecord(rec["pause"], `${path}.pause`);
  const capsRec = asOptionalRecord(rec["capabilities"], `${path}.capabilities`) ?? {};

  return {
    id: asSandboxId(idRaw),
    status,
    endpointUrl: asOptionalString(rec["endpoint_url"], `${path}.endpoint_url`) ?? "",
    agentId: agentIdRaw && agentIdRaw.length > 0 ? asAgentId(agentIdRaw) : undefined,
    agentSlug: agentSlugRaw && agentSlugRaw.length > 0 ? asAgentSlug(agentSlugRaw) : undefined,
    displayName: asOptionalString(rec["display_name"], `${path}.display_name`) ?? "",
    instanceType: asOptionalString(rec["instance_type"], `${path}.instance_type`) ?? "",
    idcName: asOptionalString(rec["idc_name"], `${path}.idc_name`) ?? "",
    statusStale: asOptionalBoolean(rec["status_stale"], `${path}.status_stale`) ?? false,
    lastError: asOptionalString(rec["last_error"], `${path}.last_error`) ?? "",
    runtime: asOptionalString(rec["runtime"], `${path}.runtime`) ?? "",
    capabilities: capsRec,
    expiresAt: asOptionalString(rec["expires_at"], `${path}.expires_at`) ?? "",
    expiryPinned: asOptionalBoolean(rec["expiry_pinned"], `${path}.expiry_pinned`) ?? false,
    metadata: asOptionalStringRecord(rec["metadata"], `${path}.metadata`),
    sourceSnapshotId:
      sourceSnapRaw && sourceSnapRaw.length > 0 ? asSnapshotId(sourceSnapRaw) : undefined,
    pausedAt:
      (pauseRec ? asOptionalString(pauseRec["paused_at"], `${path}.pause.paused_at`) : undefined) ??
      asOptionalString(rec["paused_at"], `${path}.paused_at`) ??
      "",
    pausedExpireAt:
      (pauseRec
        ? asOptionalString(pauseRec["paused_expire_at"], `${path}.pause.paused_expire_at`)
        : undefined) ??
      asOptionalString(rec["paused_expire_at"], `${path}.paused_expire_at`) ??
      "",
    raw: rec,
  };
}

export function decodeAgentBoxExecution(body: Uint8Array, statusCode: number): AgentBoxExecution {
  const rec = asRecord(parseJsonBytes(body, "agentboxExecution"), "agentboxExecution");
  const idRaw =
    asOptionalString(rec["execution_id"], "agentboxExecution.execution_id") ??
    asString(rec["id"], "agentboxExecution.id");
  return {
    id: asExecutionId(idRaw),
    status: asOptionalString(rec["status"], "agentboxExecution.status") ?? "",
    exitCode: asNullableNumber(rec["exit_code"], "agentboxExecution.exit_code"),
    stdout: asOptionalString(rec["stdout"], "agentboxExecution.stdout") ?? "",
    stderr: asOptionalString(rec["stderr"], "agentboxExecution.stderr") ?? "",
    accepted: statusCode === 202,
    raw: rec,
  };
}

export function decodeAgentBoxExpiry(body: Uint8Array): AgentBoxSandboxExpiry {
  const rec = asRecord(parseJsonBytes(body, "setTimeout"), "setTimeout");
  return {
    taskId: asSandboxId(asString(rec["task_id"], "setTimeout.task_id")),
    expiresAt: asOptionalString(rec["expires_at"], "setTimeout.expires_at") ?? "",
    expiryPinned: asOptionalBoolean(rec["expiry_pinned"], "setTimeout.expiry_pinned") ?? true,
  };
}

export function decodeAgentBoxPause(body: Uint8Array): AgentBoxSandboxPause {
  const rec = asRecord(parseJsonBytes(body, "pause"), "pause");
  return {
    taskId: asSandboxId(asString(rec["task_id"], "pause.task_id")),
    state: asOptionalString(rec["state"], "pause.state") ?? "pausing",
  };
}

export function decodeAgentBoxResume(body: Uint8Array): AgentBoxSandboxResume {
  const rec = asRecord(parseJsonBytes(body, "resume"), "resume");
  return {
    taskId: asSandboxId(asString(rec["task_id"], "resume.task_id")),
    state: asOptionalString(rec["state"], "resume.state") ?? "resuming",
    expiryPinned: asOptionalBoolean(rec["expiry_pinned"], "resume.expiry_pinned") ?? false,
  };
}

export function decodeAgentBoxSnapshotRecord(
  raw: unknown,
  path: string,
  agentSlug?: AgentSlug,
): AgentBoxSnapshotRecord {
  const rec = asRecord(raw, path);
  const idRaw = asString(rec["id"], `${path}.id`);
  const agentIdRaw = asOptionalString(rec["deployment_id"], `${path}.deployment_id`);
  const sourceSandboxRaw = asOptionalString(rec["source_task_id"], `${path}.source_task_id`);

  return {
    id: asSnapshotId(idRaw),
    name: asOptionalString(rec["name"], `${path}.name`) ?? "",
    status: asOptionalString(rec["status"], `${path}.status`) ?? "",
    statusReason: asOptionalString(rec["status_reason"], `${path}.status_reason`) ?? "",
    failureCode: asOptionalString(rec["failure_code"], `${path}.failure_code`) ?? "",
    agentId: agentIdRaw && agentIdRaw.length > 0 ? asAgentId(agentIdRaw) : undefined,
    agentSlug,
    sourceSandboxId:
      sourceSandboxRaw && sourceSandboxRaw.length > 0 ? asSandboxId(sourceSandboxRaw) : undefined,
    idcName: asOptionalString(rec["idc_name"], `${path}.idc_name`) ?? "",
    productName: asOptionalString(rec["product_name"], `${path}.product_name`) ?? "",
    vcpu: asOptionalNumber(rec["vcpu"], `${path}.vcpu`) ?? 0,
    ramMb: asOptionalNumber(rec["ram_mb"], `${path}.ram_mb`) ?? 0,
    diskSizeMb: asOptionalNumber(rec["disk_size_mb"], `${path}.disk_size_mb`) ?? 0,
    architecture: asOptionalString(rec["architecture"], `${path}.architecture`) ?? "",
    createdBy: asOptionalString(rec["created_by"], `${path}.created_by`) ?? "",
    createdAt: asOptionalString(rec["created_at"], `${path}.created_at`) ?? "",
    readyAt: asOptionalString(rec["ready_at"], `${path}.ready_at`) ?? "",
    raw: rec,
  };
}

export function decodeAgentBoxSnapshotDeletion(body: Uint8Array): AgentBoxSnapshotDeletion {
  const rec = asRecord(parseJsonBytes(body, "deleteSnapshot"), "deleteSnapshot");
  return {
    snapshotId: asSnapshotId(asString(rec["snapshot_id"], "deleteSnapshot.snapshot_id")),
    status: asOptionalString(rec["status"], "deleteSnapshot.status") ?? "deleting",
  };
}
