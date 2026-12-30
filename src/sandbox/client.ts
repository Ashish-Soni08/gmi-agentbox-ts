import { asControlPlaneToken, type ControlPlaneToken, type SandboxKey } from "../core/brands.js";
import { parseSandboxV2Error } from "../core/errors.js";
import { HttpTransport } from "../core/http.js";
import { PlaneClient, readEnv } from "../core/plane.js";
import { assertValidApiKey, assertValidBaseUrl } from "../core/validation.js";
import { ProductCatalogCollection, QuotaCollection } from "./catalog.js";
import type { ControlPlaneDeps } from "./deps.js";
import { SandboxCollection } from "./sandboxes.js";
import { SnapshotCollection } from "./snapshots.js";
import { TemplateCollection } from "./templates.js";
import type { SandboxClientOptions } from "./types.js";

export const DEFAULT_SANDBOX_BASE_URL = "https://console.gmicloud.ai/api/v2";

function defaultDataPlaneUrlBuilder(sandboxKey: SandboxKey, domain: string): string {
  return `https://${sandboxKey}.${domain}`;
}

export class SandboxClient {
  readonly baseUrl: string;
  readonly defaultIdcName: string | undefined;
  readonly sandboxes: SandboxCollection;
  readonly templates: TemplateCollection;
  readonly snapshots: SnapshotCollection;
  readonly products: ProductCatalogCollection;
  readonly quotas: QuotaCollection;

  private readonly apiKey: ControlPlaneToken;
  private readonly transport: HttpTransport;

  constructor(options?: SandboxClientOptions) {
    const rawKey = options?.apiKey ?? readEnv("GMI_SANDBOX_API_KEY");
    this.apiKey = asControlPlaneToken(assertValidApiKey(rawKey, "GMI_SANDBOX_API_KEY"));

    const rawBaseUrl =
      options?.baseUrl ?? readEnv("GMI_SANDBOX_BASE_URL") ?? DEFAULT_SANDBOX_BASE_URL;
    this.baseUrl = assertValidBaseUrl(rawBaseUrl, "baseUrl");

    const envIdc = readEnv("GMI_SANDBOX_IDC_NAME")?.trim();
    const optIdc = options?.defaultIdcName?.trim();
    this.defaultIdcName =
      optIdc && optIdc.length > 0 ? optIdc : envIdc && envIdc.length > 0 ? envIdc : undefined;

    this.transport = new HttpTransport({
      fetch: options?.fetch,
      timeoutMs: options?.timeoutMs,
      maxRetries: options?.maxRetries,
      retryBaseDelayMs: options?.retryBaseDelayMs,
      retryOnHttpStatus: options?.retryOnHttpStatus,
      sleep: options?.sleep,
      onTelemetry: options?.onTelemetry,
      errorParser: parseSandboxV2Error,
    });

    const plane = new PlaneClient({
      transport: this.transport,
      baseUrl: this.baseUrl,
      authHeaders: () => ({
        Accept: "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      }),
      sleep: options?.sleep,
      now: options?.now,
    });

    const cpDeps: ControlPlaneDeps = {
      plane,
      defaultIdcName: this.defaultIdcName,
    };

    this.snapshots = new SnapshotCollection(cpDeps);
    this.templates = new TemplateCollection(cpDeps);
    this.products = new ProductCatalogCollection(cpDeps);
    this.quotas = new QuotaCollection(cpDeps);
    this.sandboxes = new SandboxCollection({
      ...cpDeps,
      snapshots: this.snapshots,
      dataPlaneUrlBuilder: options?.dataPlaneUrlBuilder ?? defaultDataPlaneUrlBuilder,
    });
  }
}
