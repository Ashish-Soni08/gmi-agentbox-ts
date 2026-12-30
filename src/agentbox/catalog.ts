import { buildUrl, type HttpTransport, type QueryParams } from "../core/http.js";
import { decodeIdcList, decodeProductList } from "./decoders.js";
import type { AgentBoxProduct, Idc } from "./types.js";

export interface AgentBoxDeps {
  readonly transport: HttpTransport;
  readonly baseUrl: string;
  readonly authHeaders: () => Record<string, string>;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

export class IdcCollection {
  private readonly deps: AgentBoxDeps;

  constructor(deps: AgentBoxDeps) {
    this.deps = deps;
  }

  async list(params?: {
    readonly runtime?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly Idc[]> {
    const query: QueryParams = { runtime: params?.runtime };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/idcs", query),
      headers: this.deps.authHeaders(),
      signal: params?.signal,
    });
    return decodeIdcList(resp.body);
  }
}

export class ProductCollection {
  private readonly deps: AgentBoxDeps;

  constructor(deps: AgentBoxDeps) {
    this.deps = deps;
  }

  async list(params?: {
    readonly idcName?: string | undefined;
    readonly runtime?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly AgentBoxProduct[]> {
    const query: QueryParams = {
      idc_name: params?.idcName,
      runtime: params?.runtime,
    };
    const resp = await this.deps.transport.request({
      method: "GET",
      url: buildUrl(this.deps.baseUrl, "/products", query),
      headers: this.deps.authHeaders(),
      signal: params?.signal,
    });
    return decodeProductList(resp.body);
  }
}
