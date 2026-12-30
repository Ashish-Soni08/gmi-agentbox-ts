import { ValidationError } from "../core/errors.js";
import { buildUrl, type QueryParams } from "../core/http.js";
import { decodeProductCatalogList, decodeQuotaUsage } from "./decoders.js";
import type { ControlPlaneDeps } from "./snapshots.js";
import type {
  ListProductsInput,
  ProductCatalogItem,
  QuotaUsage,
  RequestOptions,
} from "./types.js";

export class ProductCatalogCollection {
  private readonly deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
  }

  async list(input?: ListProductsInput): Promise<readonly ProductCatalogItem[]> {
    const idcName = (input?.idcName ?? this.deps.defaultIdcName ?? "").trim();
    if (idcName.length === 0) {
      throw new ValidationError(
        "idcName is required for products.list (pass idcName or configure defaultIdcName / GMI_SANDBOX_IDC_NAME)",
      );
    }

    const query: QueryParams = {
      idc_name: idcName,
      include_unavailable: input?.includeUnavailable,
    };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/products", query),
      headers: this.deps.authHeaders(),
      signal: input?.signal,
    });
    return decodeProductCatalogList(resp.body);
  }
}

export class QuotaCollection {
  private readonly deps: ControlPlaneDeps;

  constructor(deps: ControlPlaneDeps) {
    this.deps = deps;
  }

  async get(options?: RequestOptions): Promise<QuotaUsage> {
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/quota-usage"),
      headers: this.deps.authHeaders(),
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    return decodeQuotaUsage(resp.body);
  }
}
