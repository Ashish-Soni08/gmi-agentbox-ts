import { asControlPlaneToken, type ControlPlaneToken } from "../core/brands.js";
import { parseAgentBoxV1Error } from "../core/errors.js";
import { HttpTransport } from "../core/http.js";
import { PlaneClient, readEnv } from "../core/plane.js";
import { assertValidApiKey, assertValidBaseUrl } from "../core/validation.js";
import { AgentCollection } from "./agents.js";
import { IdcCollection, ProductCollection } from "./catalog.js";
import { decodeEligibility } from "./decoders.js";
import { AgentBoxSandboxCollection } from "./sandboxes.js";
import { AgentBoxSnapshotCollection } from "./snapshots.js";
import type { AgentBoxClientOptions, AgentBoxRequestOptions, Eligibility } from "./types.js";

export const DEFAULT_AGENTBOX_BASE_URL = "https://api.gmi-serving.com/v1/agents";

export class AgentBoxClient {
  readonly baseUrl: string;
  readonly idcs: IdcCollection;
  readonly products: ProductCollection;
  readonly agents: AgentCollection;
  readonly sandboxes: AgentBoxSandboxCollection;
  readonly snapshots: AgentBoxSnapshotCollection;

  private readonly apiKey: ControlPlaneToken;
  private readonly plane: PlaneClient;

  constructor(options?: AgentBoxClientOptions) {
    const rawKey = options?.apiKey ?? readEnv("GMI_AGENTBOX_API_KEY");
    this.apiKey = asControlPlaneToken(assertValidApiKey(rawKey, "GMI_AGENTBOX_API_KEY"));

    const rawBaseUrl =
      options?.baseUrl ?? readEnv("GMI_AGENTBOX_BASE_URL") ?? DEFAULT_AGENTBOX_BASE_URL;
    this.baseUrl = assertValidBaseUrl(rawBaseUrl, "baseUrl");

    const transport = new HttpTransport({
      fetch: options?.fetch,
      timeoutMs: options?.timeoutMs,
      maxRetries: options?.maxRetries,
      retryBaseDelayMs: options?.retryBaseDelayMs,
      retryOnHttpStatus: options?.retryOnHttpStatus,
      sleep: options?.sleep,
      onTelemetry: options?.onTelemetry,
      errorParser: parseAgentBoxV1Error,
    });

    this.plane = new PlaneClient({
      transport,
      baseUrl: this.baseUrl,
      authHeaders: () => ({
        Accept: "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      }),
      sleep: options?.sleep,
      now: options?.now,
    });

    this.idcs = new IdcCollection(this.plane);
    this.products = new ProductCollection(this.plane);
    this.snapshots = new AgentBoxSnapshotCollection(this.plane);
    this.sandboxes = new AgentBoxSandboxCollection(this.plane, this.snapshots);
    this.agents = new AgentCollection(this.plane, this.sandboxes, this.snapshots);
  }

  async eligibility(options?: AgentBoxRequestOptions): Promise<Eligibility> {
    const resp = await this.plane.request("GET", "/eligibility", {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeEligibility(resp.body);
  }
}
