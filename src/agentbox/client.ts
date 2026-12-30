import { asControlPlaneToken, type ControlPlaneToken } from "../core/brands.js";
import { parseAgentBoxV1Error } from "../core/errors.js";
import { buildUrl, HttpTransport } from "../core/http.js";
import { assertValidApiKey, assertValidBaseUrl } from "../core/validation.js";
import { AgentCollection } from "./agents.js";
import { IdcCollection, ProductCollection, type AgentBoxDeps } from "./catalog.js";
import { decodeEligibility } from "./decoders.js";
import { AgentBoxSandboxCollection } from "./sandboxes.js";
import { AgentBoxSnapshotCollection } from "./snapshots.js";
import type { AgentBoxClientOptions, AgentBoxRequestOptions, Eligibility } from "./types.js";

export const DEFAULT_AGENTBOX_BASE_URL = "https://api.gmi-serving.com/v1/agents";

function readEnv(name: string): string | undefined {
  if (typeof process === "undefined" || typeof process.env === "undefined") {
    return undefined;
  }
  return process.env[name];
}

export class AgentBoxClient {
  readonly baseUrl: string;
  readonly idcs: IdcCollection;
  readonly products: ProductCollection;
  readonly agents: AgentCollection;
  readonly sandboxes: AgentBoxSandboxCollection;
  readonly snapshots: AgentBoxSnapshotCollection;

  private readonly apiKey: ControlPlaneToken;
  private readonly transport: HttpTransport;
  private readonly deps: AgentBoxDeps;

  constructor(options?: AgentBoxClientOptions) {
    const rawKey = options?.apiKey ?? readEnv("GMI_AGENTBOX_API_KEY");
    this.apiKey = asControlPlaneToken(assertValidApiKey(rawKey, "GMI_AGENTBOX_API_KEY"));

    const rawBaseUrl =
      options?.baseUrl ?? readEnv("GMI_AGENTBOX_BASE_URL") ?? DEFAULT_AGENTBOX_BASE_URL;
    this.baseUrl = assertValidBaseUrl(rawBaseUrl, "baseUrl");

    this.transport = new HttpTransport({
      fetch: options?.fetch,
      timeoutMs: options?.timeoutMs,
      maxRetries: options?.maxRetries,
      retryBaseDelayMs: options?.retryBaseDelayMs,
      retryOnHttpStatus: options?.retryOnHttpStatus,
      sleep: options?.sleep,
      onTelemetry: options?.onTelemetry,
      errorParser: parseAgentBoxV1Error,
    });

    this.deps = {
      transport: this.transport,
      baseUrl: this.baseUrl,
      authHeaders: () => ({
        Accept: "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      }),
      sleep: options?.sleep,
      now: options?.now,
    };

    this.idcs = new IdcCollection(this.deps);
    this.products = new ProductCollection(this.deps);
    this.snapshots = new AgentBoxSnapshotCollection(this.deps);
    this.sandboxes = new AgentBoxSandboxCollection(this.deps, this.snapshots);
    this.agents = new AgentCollection(this.deps, this.sandboxes, this.snapshots);
    this.snapshots.setListSource(this.agents);
  }

  async eligibility(options?: AgentBoxRequestOptions): Promise<Eligibility> {
    const resp = await this.transport.request({
      method: "GET",
      url: buildUrl(this.baseUrl, "/eligibility"),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeEligibility(resp.body);
  }

  health(): { readonly status: "ok"; readonly baseUrl: string; readonly authenticated: boolean } {
    return {
      status: "ok",
      baseUrl: this.baseUrl,
      authenticated: this.apiKey.length > 0,
    };
  }
}
