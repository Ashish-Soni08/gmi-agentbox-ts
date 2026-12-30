import type {
  BuildId,
  ControlPlaneToken,
  DataPlaneToken,
  ExecutionId,
  SandboxId,
  SandboxKey,
  SnapshotId,
  TemplateFileId,
  TemplateId,
} from "../core/brands.js";
import type { FetchLike, TelemetryEvent } from "../core/http.js";

export const SANDBOX_CONTROL_STATES = [
  "provisioning",
  "running",
  "pausing",
  "paused",
  "resuming",
  "evicting",
  "checkpointing",
  "updating",
  "failed",
  "deleting",
  "deleted",
] as const;

export type SandboxState = (typeof SANDBOX_CONTROL_STATES)[number];

export const SANDBOX_EXEC_STATUSES = [
  "pending",
  "running",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
] as const;

export type SandboxExecStatus = (typeof SANDBOX_EXEC_STATUSES)[number];
export type TerminalSandboxExecStatus = "succeeded" | "failed" | "cancelled" | "timed_out";
export type NonTerminalSandboxExecStatus = "pending" | "running" | "cancelling";

export const SANDBOX_SNAPSHOT_STATUSES = [
  "creating",
  "ready",
  "error",
  "deleting",
  "delete_failed",
] as const;

export type SandboxSnapshotStatus = (typeof SANDBOX_SNAPSHOT_STATUSES)[number];

export const BUILD_STATUSES = ["waiting", "building", "ready", "error"] as const;
export type BuildStatus = (typeof BUILD_STATUSES)[number];

export const BUILD_TRIGGERS = ["initial_build", "rebuild", "snapshot"] as const;
export type BuildTrigger = (typeof BUILD_TRIGGERS)[number];

export const BUILD_SOURCE_TYPES = ["image", "template", "sandbox", "dockerfile"] as const;
export type BuildSourceType = (typeof BUILD_SOURCE_TYPES)[number];

export const ARTIFACT_STATES = [
  "absent",
  "unknown",
  "available",
  "reclaimed",
  "retained",
] as const;
export type ArtifactState = (typeof ARTIFACT_STATES)[number];

export const SANDBOX_SHELL_STATUSES = ["creating", "ready", "attached", "closed"] as const;
export type SandboxShellStatus = (typeof SANDBOX_SHELL_STATUSES)[number];

export interface RequestOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface WaitOptions {
  readonly timeoutMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly requestId: string | undefined;
}

export interface SandboxClientOptions {
  readonly apiKey?: ControlPlaneToken | string | undefined;
  readonly baseUrl?: string | undefined;
  readonly defaultIdcName?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly retryOnHttpStatus?: ((statusCode: number, attempt: number) => boolean) | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly onTelemetry?: ((event: TelemetryEvent) => void) | undefined;
  readonly dataPlaneUrlBuilder?: ((sandboxKey: SandboxKey, domain: string) => string) | undefined;
}

export interface DataPlaneConnection {
  readonly sandboxKey: SandboxKey;
  readonly domain: string;
  readonly dataPlaneUrl: string;
  readonly accessToken: DataPlaneToken;
  readonly trafficAccessToken: string;
}

export interface EgressAllowlist {
  readonly allowedHostnames?: readonly string[] | undefined;
  readonly allowedCidrs?: readonly string[] | undefined;
}

export type EgressConfig =
  | { readonly enabled: false; readonly allowedHostnames?: never; readonly allowedCidrs?: never }
  | ({ readonly enabled: true } & EgressAllowlist);

export interface SandboxDefaultUser {
  readonly username: string;
  readonly uid?: number | undefined;
}

export type CreateSandboxInput = (
  | {
      readonly templateId: TemplateId | string;
      readonly snapshotId?: never;
      readonly product?: string | undefined;
    }
  | {
      readonly snapshotId: SnapshotId | string;
      readonly templateId?: never;
      readonly product?: never;
    }
) & {
  readonly idcName?: string | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly envVars?: Readonly<Record<string, string>> | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly defaultUser?: SandboxDefaultUser | undefined;
  readonly secure?: boolean | undefined;
  readonly autoPause?: boolean | undefined;
  readonly egress?: EgressConfig | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly signal?: AbortSignal | undefined;
};

export interface ListSandboxesInput {
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly idcName?: string | undefined;
  readonly state?: SandboxState | readonly SandboxState[] | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ConnectSandboxOptions {
  readonly timeoutSeconds?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ResumeSandboxOptions {
  readonly timeoutSeconds?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SandboxResources {
  readonly vcpu: number;
  readonly memoryMb: number;
  readonly diskMb: number | undefined;
}

export interface SandboxFailure {
  readonly code: string;
  readonly message: string;
  readonly occurredAt: string | undefined;
}

export interface SandboxDeletion {
  readonly code: string;
  readonly initiator: string | undefined;
  readonly message: string | undefined;
  readonly requestedAt: string | undefined;
  readonly completedAt: string | undefined;
}

export interface SandboxMutationResult {
  readonly action: string | undefined;
  readonly status: string;
  readonly errorCode: string | undefined;
  readonly message: string | undefined;
  readonly completedAt: string | undefined;
}

export interface SandboxLifecycle {
  readonly autoResume: boolean | undefined;
  readonly onTimeout: string | undefined;
}

export interface SandboxPauseInfo {
  readonly code: string | undefined;
  readonly initiator: string | undefined;
  readonly message: string | undefined;
  readonly requestedAt: string | undefined;
}

export interface SandboxEgressPolicy {
  readonly allowedHostnames: readonly string[];
  readonly allowedCidrs: readonly string[];
}

export interface SandboxRecord {
  readonly id: SandboxId;
  readonly sandboxKey: SandboxKey | undefined;
  readonly templateId: TemplateId | undefined;
  readonly snapshotId: SnapshotId | undefined;
  readonly idcName: string | undefined;
  readonly state: SandboxState;
  readonly product: string | undefined;
  readonly productName: string | undefined;
  readonly domain: string | undefined;
  readonly resources: SandboxResources | undefined;
  readonly metadata: Readonly<Record<string, string>>;
  readonly latestOperation: SandboxMutationResult | undefined;
  readonly failure: SandboxFailure | undefined;
  readonly deletion: SandboxDeletion | undefined;
  readonly lifecycle: SandboxLifecycle | undefined;
  readonly pause: SandboxPauseInfo | undefined;
  readonly egressControl: boolean | undefined;
  readonly egress: SandboxEgressPolicy | undefined;
  readonly createdAt: string | undefined;
  readonly startedAt: string | undefined;
  readonly runningAt: string | undefined;
  readonly endAt: string | undefined;
  readonly endedAt: string | undefined;
  readonly pausedAt: string | undefined;
  readonly pausedExpireAt: string | undefined;
}

export interface SetTimeoutResult {
  readonly id: SandboxId;
  readonly oldEndAt: string | undefined;
  readonly newEndAt: string | undefined;
  readonly requestId: string | undefined;
}

export interface EgressActionResult {
  readonly state: SandboxState | undefined;
  readonly applied: "immediate" | "eventual";
  readonly lastMutation: SandboxMutationResult | undefined;
  readonly requestId: string | undefined;
}

export interface RunCommandInput {
  readonly command: string;
  readonly envs?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
  readonly user?: string | undefined;
  readonly executionTimeoutSeconds?: number | undefined;
  readonly wait?: boolean | undefined;
  readonly waitTimeoutSeconds?: number | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface WaitExecutionOptions extends WaitOptions {
  readonly cancelOnTimeout?: boolean | undefined;
}

interface ExecutionBase {
  readonly executionId: ExecutionId;
  readonly sandboxId: SandboxId | undefined;
  readonly requestId: string | undefined;
  readonly terminationReason: string | undefined;
  readonly failureReason: string | undefined;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly startedAt: string | undefined;
  readonly completedAt: string | undefined;
  readonly accepted: boolean;
}

export interface NonTerminalExecution extends ExecutionBase {
  readonly status: NonTerminalSandboxExecStatus;
  readonly exitCode: null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SucceededExecution extends ExecutionBase {
  readonly status: "succeeded";
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface FailedExecution extends ExecutionBase {
  readonly status: "failed" | "cancelled" | "timed_out";
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type ExecutionData = NonTerminalExecution | SucceededExecution | FailedExecution;

export interface FileReadOptions {
  readonly username?: string | undefined;
  readonly range?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface FileDownloadResult {
  readonly content: Uint8Array;
  readonly filename: string;
  readonly contentType: string | undefined;
  readonly status: number;
  readonly isPartial: boolean;
  readonly contentRange: string | undefined;
  readonly acceptRanges: "bytes" | "none";
  readonly headers: Headers;
}

export interface FileWriteOptions {
  readonly username?: string | undefined;
  readonly filename?: string | undefined;
  readonly contentType?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface FileUploadEntry {
  readonly path: string;
  readonly name: string;
  readonly type: "file";
}

export type ShellControlInput =
  | { readonly action: "resize"; readonly cols: number; readonly rows: number }
  | { readonly action: "close"; readonly cols?: never; readonly rows?: never };

export interface ShellLaunchResult {
  readonly requestId: string | undefined;
  readonly sandboxKey: SandboxKey | undefined;
  readonly status: SandboxShellStatus;
  readonly connectUrl: string | undefined;
  readonly code: string | undefined;
  readonly accepted: boolean;
}

export interface ShellControlResult {
  readonly requestId: string | undefined;
  readonly sandboxKey: SandboxKey | undefined;
  readonly status: SandboxShellStatus;
}

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface WebSocketConstructor {
  new (
    url: string,
    protocolsOrOptions?: string | string[] | Record<string, unknown>,
  ): WebSocketLike;
}

export interface ShellAttachOptions {
  readonly connectUrl?: string | undefined;
  readonly WebSocket?: WebSocketConstructor | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CreateSnapshotInput {
  readonly sandboxId: SandboxId | string;
  readonly name?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CreateSandboxSnapshotOptions {
  readonly name?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ListSnapshotsInput {
  readonly sourceSandboxId?: SandboxId | string | undefined;
  readonly name?: string | undefined;
  readonly status?: SandboxSnapshotStatus | undefined;
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface UpdateSnapshotInput {
  readonly name?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SnapshotRecord {
  readonly id: SnapshotId;
  readonly idcName: string | undefined;
  readonly name: string;
  readonly status: SandboxSnapshotStatus;
  readonly sourceSandboxId: SandboxId | undefined;
  readonly sourceTemplateId: TemplateId | undefined;
  readonly sourceBuildId: BuildId | undefined;
  readonly vcpu: number | undefined;
  readonly ramMb: number | undefined;
  readonly diskSizeMb: number | undefined;
  readonly architecture: string | undefined;
  readonly product: string | undefined;
  readonly productName: string | undefined;
  readonly metadata: Readonly<Record<string, string>>;
  readonly failureCode: string | undefined;
  readonly statusReason: string | undefined;
  readonly readyAt: string | undefined;
  readonly createdAt: string | undefined;
  readonly updatedAt: string | undefined;
}

export interface EffectiveResources {
  readonly cpuCount: number;
  readonly memoryMb: number;
}

export interface RegistryCredential {
  readonly username: string;
  readonly password: string;
}

export type BuildSource =
  | {
      readonly type: "image";
      readonly image: string;
      readonly registryCredential?: RegistryCredential | undefined;
    }
  | {
      readonly type: "dockerfile";
      readonly dockerfile: string;
    }
  | {
      readonly type: "template";
      readonly templateId: TemplateId | string;
    };

export interface TemplateFileContext {
  readonly fileId: TemplateFileId | string;
  readonly destination?: string | undefined;
}

export interface BuildDefinition {
  readonly source: BuildSource;
  readonly defaultUser?: SandboxDefaultUser | undefined;
  readonly commands?: readonly string[] | undefined;
  readonly envs?: Readonly<Record<string, string>> | undefined;
  readonly buildTimeoutSec?: number | undefined;
  readonly startCmd?: string | undefined;
  readonly readyCmd?: string | undefined;
  readonly fileContext?: TemplateFileContext | undefined;
}

export interface PresetResourceSelection {
  readonly type: "preset";
  readonly product: string;
}

export type ResourceSelection = PresetResourceSelection;

export interface CreateTemplateInput {
  readonly name: string;
  readonly resources: ResourceSelection;
  readonly idempotencyKey: string;
  readonly idcName?: string | undefined;
  readonly description?: string | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly build?: BuildDefinition | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ListTemplatesInput {
  readonly idcName?: string | undefined;
  readonly name?: string | undefined;
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface UpdateTemplateInput {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface TemplateRecord {
  readonly id: TemplateId;
  readonly name: string;
  readonly idcName: string | undefined;
  readonly status: string | undefined;
  readonly failureCode: string | undefined;
  readonly statusReason: string | undefined;
  readonly sourceType: BuildSourceType | undefined;
  readonly product: string | undefined;
  readonly productName: string | undefined;
  readonly resources: EffectiveResources | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly currentBuildId: BuildId | undefined;
  readonly latestBuildId: BuildId | undefined;
  readonly latestBuildStatus: BuildStatus | undefined;
  readonly rebuildable: boolean | undefined;
  readonly deletedAt: string | undefined;
  readonly createdAt: string | undefined;
  readonly updatedAt: string | undefined;
}

export interface TemplateMutationResult {
  readonly id: TemplateId;
  readonly buildId: BuildId | undefined;
  readonly status: BuildStatus | undefined;
  readonly requestId: string | undefined;
}

export interface TemplateBuildFailure {
  readonly code: string;
  readonly message: string;
}

export interface TemplateBuildRecord {
  readonly id: BuildId;
  readonly templateId: TemplateId;
  readonly trigger: BuildTrigger | undefined;
  readonly status: BuildStatus;
  readonly artifactState: ArtifactState | undefined;
  readonly sourceType: BuildSourceType | undefined;
  readonly product: string | undefined;
  readonly productName: string | undefined;
  readonly resources: EffectiveResources | undefined;
  readonly commands: readonly string[];
  readonly startCmd: string | undefined;
  readonly readyCmd: string | undefined;
  readonly buildTimeoutSec: number | undefined;
  readonly failure: TemplateBuildFailure | undefined;
  readonly createdAt: string | undefined;
  readonly startedAt: string | undefined;
  readonly finishedAt: string | undefined;
}

export interface ListTemplateBuildsInput {
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface BuildLogEntry {
  readonly offset: number;
  readonly level: string;
  readonly message: string;
  readonly timestamp: string | undefined;
}

export interface BuildLogPage {
  readonly entries: readonly BuildLogEntry[];
  readonly nextOffset: number;
  readonly hasMore: boolean;
  readonly requestId: string | undefined;
}

export interface BuildLogParams {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly level?: "debug" | "info" | "warn" | "error" | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CreateTemplateFileInput {
  readonly name: string;
  readonly contentType?: "application/gzip" | "application/x-tar" | string | undefined;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly signal?: AbortSignal | undefined;
}

export interface TemplateFileUpload {
  readonly id: TemplateFileId;
  readonly state: string;
  readonly statusUrl: string | undefined;
  readonly upload: {
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  };
  readonly expiresAt: string | undefined;
}

export interface TemplateFileRecord {
  readonly id: TemplateFileId;
  readonly name: string | undefined;
  readonly state: string;
  readonly sizeBytes: number | undefined;
  readonly sha256: string | undefined;
  readonly expiresAt: string | undefined;
  readonly failureCode: string | undefined;
  readonly statusReason: string | undefined;
}

export interface ProductCatalogItem {
  readonly resourceType: "sandbox";
  readonly product: string;
  readonly name: string;
  readonly status: "active" | "unavailable";
  readonly resources: EffectiveResources;
}

export interface ListProductsInput {
  readonly idcName?: string | undefined;
  readonly includeUnavailable?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface QuotaUsageItem {
  readonly idcName: string | undefined;
  readonly resourceType: string;
  readonly quotaName: string;
  readonly quotaValue: number | undefined;
  readonly quota: number | undefined;
  readonly source: string | undefined;
  readonly used: number;
}

export interface QuotaUsage {
  readonly orgId: string;
  readonly items: readonly QuotaUsageItem[];
  readonly requestId: string | undefined;
}
