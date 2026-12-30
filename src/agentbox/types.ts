import type {
  AgentId,
  AgentSlug,
  BuildId,
  ControlPlaneToken,
  ExecutionId,
  SandboxId,
  SnapshotId,
} from "../core/brands.js";
import type { FetchLike, TelemetryEvent } from "../core/http.js";
import type { SseEvent } from "../core/sse.js";
import type { WebSocketConstructor } from "../core/websocket.js";
export type { WebSocketConstructor, WebSocketLike } from "../core/websocket.js";

export type AgentRuntime = "sandbox" | "container";

export interface AgentBoxRequestOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface AgentBoxWaitOptions {
  readonly timeoutMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentBoxPage<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface AgentBoxClientOptions {
  readonly apiKey?: ControlPlaneToken | string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly retryOnHttpStatus?: ((statusCode: number, attempt: number) => boolean) | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly onTelemetry?: ((event: TelemetryEvent) => void) | undefined;
}

export interface Eligibility {
  readonly eligible: boolean;
  readonly dataCenters: readonly string[];
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface Idc {
  readonly idcId: string;
  readonly name: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface AgentBoxProduct {
  readonly instanceType: string;
  readonly price: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface AgentCreateInput {
  readonly title: string;
  readonly imageUrl: string;
  readonly runtime?: AgentRuntime | string | undefined;
  readonly idc?: string | undefined;
  readonly instanceType?: string | undefined;
  readonly deploymentType?: string | undefined;
  readonly env?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly ports?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly assignPublicIp?: boolean | undefined;
  readonly imageCredential?: { readonly username: string; readonly secret: string } | undefined;
  readonly shortDesc?: string | undefined;
  readonly shareStorageMountPath?: string | undefined;
  readonly cloneSourceId?: string | undefined;
  readonly startCmd?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentRecord {
  readonly id: AgentId;
  readonly slug: AgentSlug;
  readonly title: string;
  readonly idc: string;
  readonly imageUrl: string;
  readonly runtime: string;
  readonly templateBuildStatus: string;
  readonly templateBuildError: string;
  readonly env: readonly unknown[];
  readonly revision: number;
  readonly generatedApiKey: string;
  readonly launchable: boolean;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface AgentBoxTemplateBuildFailure {
  readonly code: string;
  readonly message: string;
}

export interface AgentBoxTemplateBuild {
  readonly id: BuildId;
  readonly templateId: string;
  readonly status: string;
  readonly trigger: string;
  readonly sourceType: string;
  readonly artifactState: string;
  readonly createdAt: string;
  readonly startedAt: string | undefined;
  readonly finishedAt: string | undefined;
  readonly failure: AgentBoxTemplateBuildFailure | undefined;
}

export interface AgentBoxBuildLogEntry {
  readonly offset: number;
  readonly level: string;
  readonly message: string;
  readonly timestamp: string | undefined;
}

export interface AgentBoxBuildLogPage {
  readonly entries: readonly AgentBoxBuildLogEntry[];
  readonly nextOffset: number;
  readonly hasMore: boolean;
}

export interface AgentBoxBuildLogParams {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly level?: "debug" | "info" | "warn" | "error" | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface LaunchSandboxInput {
  readonly instanceType?: string | undefined;
  readonly idcName?: string | undefined;
  readonly env?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly displayName?: string | undefined;
  readonly assignPublicIp?: boolean | undefined;
  readonly ports?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly storages?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly snapshotId?: SnapshotId | string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentSandboxListParams {
  readonly page?: number | undefined;
  readonly pageSize?: number | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentBoxSandboxListParams extends AgentSandboxListParams {
  readonly agentId?: AgentId | string | undefined;
  readonly status?: string | readonly string[] | undefined;
}

export interface AgentBoxSandboxRecord {
  readonly id: SandboxId;
  readonly status: string;
  readonly endpointUrl: string;
  readonly agentId: AgentId | undefined;
  readonly agentSlug: AgentSlug | undefined;
  readonly displayName: string;
  readonly instanceType: string;
  readonly idcName: string;
  readonly statusStale: boolean;
  readonly lastError: string;
  readonly runtime: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly expiresAt: string;
  readonly expiryPinned: boolean;
  readonly metadata: Readonly<Record<string, string>>;
  readonly sourceSnapshotId: SnapshotId | undefined;
  readonly pausedAt: string;
  readonly pausedExpireAt: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface AgentBoxSandboxExpiry {
  readonly taskId: SandboxId;
  readonly expiresAt: string;
  readonly expiryPinned: boolean;
}

export interface AgentBoxSandboxPause {
  readonly taskId: SandboxId;
  readonly state: string;
}

export interface AgentBoxSandboxResume {
  readonly taskId: SandboxId;
  readonly state: string;
  readonly expiryPinned: boolean;
}

export interface AgentBoxExecuteInput {
  readonly command: string;
  readonly wait?: boolean | undefined;
  readonly waitTimeoutSeconds?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentBoxExecution {
  readonly id: ExecutionId;
  readonly status: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly accepted: boolean;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface AgentBoxUploadFileInput {
  readonly path: string;
  readonly content: string | Uint8Array | Blob;
  readonly filename?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentBoxFileDownload {
  readonly content: Uint8Array;
  readonly filename: string;
  readonly headers: Headers;
}

export interface AgentBoxSnapshotRecord {
  readonly id: SnapshotId;
  readonly name: string;
  readonly status: string;
  readonly statusReason: string;
  readonly failureCode: string;
  readonly agentId: AgentId | undefined;
  readonly agentSlug: AgentSlug | undefined;
  readonly sourceSandboxId: SandboxId | undefined;
  readonly idcName: string;
  readonly productName: string;
  readonly vcpu: number;
  readonly ramMb: number;
  readonly diskSizeMb: number;
  readonly architecture: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly readyAt: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface AgentBoxSnapshotDeletion {
  readonly snapshotId: SnapshotId;
  readonly status: string;
}

export type StreamEvent = SseEvent;

export interface AgentBoxShellMessage {
  readonly type: string;
  readonly data?: string | undefined;
  readonly message?: string | undefined;
}

export interface AgentBoxShellOptions {
  readonly WebSocket?: WebSocketConstructor | undefined;
  readonly signal?: AbortSignal | undefined;
}
