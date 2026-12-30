import { buildUrl, type HttpTransport, type QueryParams } from "../core/http.js";
import {
  extractFilenameFromContentDisposition,
  validateSandboxPath,
} from "../core/validation.js";
import type { DataPlaneDeps } from "./commands.js";
import { decodeFileUploadEntries } from "./decoders.js";
import type {
  DataPlaneConnection,
  FileDownloadResult,
  FileReadOptions,
  FileUploadEntry,
  FileWriteOptions,
} from "./types.js";

export class SandboxFiles {
  private readonly transport: HttpTransport;
  private readonly connection: DataPlaneConnection;

  constructor(deps: DataPlaneDeps) {
    this.transport = deps.transport;
    this.connection = deps.connection;
  }

  async download(path: string, options?: FileReadOptions): Promise<FileDownloadResult> {
    const validPath = validateSandboxPath(path);
    const query: QueryParams = {
      path: validPath,
      username: options?.username,
    };
    const headers: Record<string, string> = {
      "X-Access-Token": this.connection.accessToken,
    };
    if (options?.range !== undefined) {
      headers["Range"] = options.range;
    }

    const resp = await this.transport.request({
      method: "GET",
      url: buildUrl(this.connection.dataPlaneUrl, "/files", query),
      headers,
      signal: options?.signal,
    });

    const acceptRangesHeader = resp.headers.get("accept-ranges")?.toLowerCase();
    const acceptRanges: "bytes" | "none" = acceptRangesHeader === "bytes" ? "bytes" : "none";
    const isPartial = resp.status === 206;

    return {
      content: resp.body,
      filename: extractFilenameFromContentDisposition(
        resp.headers.get("content-disposition"),
        validPath,
      ),
      contentType: resp.headers.get("content-type") ?? undefined,
      status: resp.status,
      isPartial,
      contentRange: resp.headers.get("content-range") ?? undefined,
      acceptRanges,
      headers: resp.headers,
    };
  }

  async read(path: string, options?: FileReadOptions): Promise<Uint8Array> {
    const result = await this.download(path, options);
    return result.content;
  }

  async readText(path: string, options?: FileReadOptions): Promise<string> {
    const bytes = await this.read(path, options);
    return new TextDecoder().decode(bytes);
  }

  async write(
    path: string,
    content: string | Uint8Array | Blob,
    options?: FileWriteOptions,
  ): Promise<readonly FileUploadEntry[]> {
    const validPath = validateSandboxPath(path);
    const filename =
      options?.filename ??
      extractFilenameFromContentDisposition(null, validPath);

    let blob: Blob;
    if (content instanceof Blob) {
      blob = content;
    } else if (typeof content === "string") {
      blob = new Blob([content], { type: options?.contentType ?? "application/octet-stream" });
    } else {
      const copy = new Uint8Array(content.byteLength);
      copy.set(content);
      blob = new Blob([copy], { type: options?.contentType ?? "application/octet-stream" });
    }

    const form = new FormData();
    form.append("file", blob, filename);

    const query: QueryParams = {
      path: validPath,
      username: options?.username,
    };

    const resp = await this.transport.request({
      method: "POST",
      url: buildUrl(this.connection.dataPlaneUrl, "/files", query),
      headers: {
        Accept: "application/json",
        "X-Access-Token": this.connection.accessToken,
      },
      body: form,
      signal: options?.signal,
    });

    if (resp.body.byteLength === 0) {
      return [{ path: validPath, name: filename, type: "file" }];
    }
    return decodeFileUploadEntries(resp.body);
  }
}
