import type { QueryParams } from "../core/http.js";
import { buildMultipartFileForm } from "../core/plane.js";
import {
  extractFilenameFromContentDisposition,
  validateSandboxPath,
} from "../core/validation.js";
import { decodeFileUploadEntries } from "./decoders.js";
import type { DataPlaneDeps } from "./deps.js";
import type {
  FileDownloadResult,
  FileReadOptions,
  FileUploadEntry,
  FileWriteOptions,
} from "./types.js";

export class SandboxFiles {
  private readonly deps: DataPlaneDeps;

  constructor(deps: DataPlaneDeps) {
    this.deps = deps;
  }

  async download(path: string, options?: FileReadOptions): Promise<FileDownloadResult> {
    const validPath = validateSandboxPath(path);
    const query: QueryParams = {
      path: validPath,
      username: options?.username,
    };
    const headers: Record<string, string> = { Accept: "*/*" };
    if (options?.range !== undefined) {
      headers["Range"] = options.range;
    }

    const resp = await this.deps.plane.request("GET", "/files", {
      query,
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
      options?.filename ?? extractFilenameFromContentDisposition(null, validPath);
    const form = buildMultipartFileForm(content, filename, options?.contentType);

    const query: QueryParams = {
      path: validPath,
      username: options?.username,
    };

    const resp = await this.deps.plane.request("POST", "/files", {
      query,
      body: form,
      signal: options?.signal,
    });

    if (resp.body.byteLength === 0) {
      return [{ path: validPath, name: filename, type: "file" }];
    }
    return decodeFileUploadEntries(resp.body);
  }
}
