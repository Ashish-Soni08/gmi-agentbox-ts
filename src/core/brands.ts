import { ValidationError } from "./errors.js";

export type Brand<T, B extends string> = T & { readonly __brand: B };

export type SandboxId = Brand<string, "SandboxId">;
export type SandboxKey = Brand<string, "SandboxKey">;
export type TemplateId = Brand<string, "TemplateId">;
export type BuildId = Brand<string, "BuildId">;
export type TemplateFileId = Brand<string, "TemplateFileId">;
export type SnapshotId = Brand<string, "SnapshotId">;
export type ExecutionId = Brand<string, "ExecutionId">;
export type AgentSlug = Brand<string, "AgentSlug">;
export type AgentId = Brand<string, "AgentId">;
export type ControlPlaneToken = Brand<string, "ControlPlaneToken">;
export type DataPlaneToken = Brand<string, "DataPlaneToken">;

function brandString<B extends string>(value: string, label: string): Brand<string, B> {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  return value as Brand<string, B>;
}

export function asSandboxId(value: string): SandboxId {
  return brandString<"SandboxId">(value, "sandboxId");
}

export function asSandboxKey(value: string): SandboxKey {
  return brandString<"SandboxKey">(value, "sandboxKey");
}

export function asTemplateId(value: string): TemplateId {
  return brandString<"TemplateId">(value, "templateId");
}

export function asBuildId(value: string): BuildId {
  return brandString<"BuildId">(value, "buildId");
}

export function asTemplateFileId(value: string): TemplateFileId {
  return brandString<"TemplateFileId">(value, "templateFileId");
}

export function asSnapshotId(value: string): SnapshotId {
  return brandString<"SnapshotId">(value, "snapshotId");
}

export function asExecutionId(value: string): ExecutionId {
  return brandString<"ExecutionId">(value, "executionId");
}

export function asAgentSlug(value: string): AgentSlug {
  return brandString<"AgentSlug">(value, "agentSlug");
}

export function asAgentId(value: string): AgentId {
  return brandString<"AgentId">(value, "agentId");
}

export function asControlPlaneToken(value: string): ControlPlaneToken {
  return brandString<"ControlPlaneToken">(value, "controlPlaneToken");
}

export function asDataPlaneToken(value: string): DataPlaneToken {
  return brandString<"DataPlaneToken">(value, "dataPlaneToken");
}
