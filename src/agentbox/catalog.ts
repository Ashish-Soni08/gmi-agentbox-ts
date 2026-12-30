import type { QueryParams } from "../core/http.js";
import type { PlaneClient } from "../core/plane.js";
import { decodeIdcList, decodeProductList } from "./decoders.js";
import type { AgentBoxProduct, Idc } from "./types.js";

export class IdcCollection {
  private readonly plane: PlaneClient;

  constructor(plane: PlaneClient) {
    this.plane = plane;
  }

  async list(params?: {
    readonly runtime?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly Idc[]> {
    const query: QueryParams = { runtime: params?.runtime };
    const resp = await this.plane.request("GET", "/idcs", {
      query,
      signal: params?.signal,
    });
    return decodeIdcList(resp.body);
  }
}

export class ProductCollection {
  private readonly plane: PlaneClient;

  constructor(plane: PlaneClient) {
    this.plane = plane;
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
    const resp = await this.plane.request("GET", "/products", {
      query,
      signal: params?.signal,
    });
    return decodeProductList(resp.body);
  }
}
