import { asControlPlaneToken, type ControlPlaneToken, type SandboxKey } from "../core/brands.js";
import { parseSandboxV2Error } from "../core/errors.js";
import { HttpTransport } from "../core/http.js";
import { assertValidApiKey, assertValidBaseUrl } from "../core/validation.js";
import { ProductCatalogCollection, QuotaCollection } from "./catalog.js";
import { openSandbox } from "./lifecycle.js";
import { SandboxCollection } from "./sandboxes.js";
import { SnapshotCollection, type ControlPlaneDeps } from "./snapshots.js";
import { TemplateCollection } from "./templates.js";
import type { CreateSandboxInput, SandboxClientOptions, WaitOptions } from "./types.js";
import type { DisposableSandbox } from "./lifecycle.js";

export const DEFAULT_SANDBOX_BASE_URL = "https://console.gmicloud.ai/api/v2";

function readEnv(name: string): string | undefined {
  if (typeof process === "undefined" || typeof process.env === "undefined") {
    return undefined;
  }
  return process.env[name];
}

function defaultDataPlaneUrlBuilder(sandboxKey: SandboxKey, domain: string): string {
  return `https://${sandboxKey}.${domain}`;
}

export class SandboxClient {
  readonly baseUrl: string;
  readonly defaultIdcName: string | undefined;
  readonly sandboxes: SandboxCollection & {
    open(input: CreateSandboxInput, waitOptions?: WaitOptions): Promise<DisposableSandbox>;
  };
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
    this.defaultIdcName = optIdc && optIdc.length > 0 ? optIdc : envIdc && envIdc.length > 0 ? envIdc : undefined;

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

    const cpDeps: ControlPlaneDeps = {
      transport: this.transport,
      baseUrl: this.baseUrl,
      authHeaders: () => ({
        Accept: "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      }),
      defaultIdcName: this.defaultIdcName,
      sleep: options?.sleep,
      now: options?.now,
    };

    this.snapshots = new SnapshotCollection(cpDeps);
    this.templates = new TemplateCollection(cpDeps);
    this.products = new ProductCatalogCollection(cpDeps);
    this.quotas = new QuotaCollection(cpDeps);

    const sandboxCollection = new SandboxCollection({
      ...cpDeps,
      snapshots: this.snapshots,
      dataPlaneUrlBuilder: options?.dataPlaneUrlBuilder ?? defaultDataPlaneUrlBuilder,
    });

    this.sandboxes = Object.assign(sandboxCollection, {
      open: (input: CreateSandboxInput, waitOptions?: WaitOptions) =>
        openSandbox(this, input, waitOptions),
    });
  }
}
