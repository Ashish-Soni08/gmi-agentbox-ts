import fs from "node:fs/promises";
import path from "node:path";
import { ApiError, GmiError, TransportError, ValidationError } from "../core/errors.js";
import type { FetchLike, HttpMethod } from "../core/http.js";
import { combineAbortSignals } from "../core/plane.js";
import type { SandboxClient } from "../sandbox/client.js";
import { assertValidTemplateCreateParams } from "../sandbox/templates.js";
import type {
  ResourceSelection,
  SandboxDefaultUser,
  TemplateBuildRecord,
  TemplateMutationResult,
  WaitOptions,
} from "../sandbox/types.js";
import { createDockerignoreMatcher, rewriteDockerfileContextPaths } from "./dockerignore.js";
import { DEFAULT_MAX_UNPACKED_BYTES, packDirectoryToTarGz } from "./tar.js";

const ALLOWED_UPLOAD_METHODS = new Set<HttpMethod>(["PUT", "POST", "PATCH"]);

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { readonly code?: unknown }).code === "ENOENT"
  );
}

export interface CreateTemplateFromDockerfileDirInput {
  readonly name: string;
  readonly contextDir: string;
  readonly resources: ResourceSelection;
  readonly idempotencyKey: string;
  readonly dockerfileName?: string | undefined;
  readonly idcName?: string | undefined;
  readonly description?: string | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly defaultUser?: SandboxDefaultUser | undefined;
  readonly envs?: Readonly<Record<string, string>> | undefined;
  readonly buildTimeoutSec?: number | undefined;
  readonly startCmd?: string | undefined;
  readonly readyCmd?: string | undefined;
  readonly contextDestination?: string | undefined;
  readonly maxUnpackedBytes?: number | undefined;
  readonly escapingSymlinks?: "error" | "skip" | undefined;
  readonly waitOptions?: WaitOptions | undefined;
  readonly fetch?: FetchLike | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DockerfileTemplateBuildResult {
  readonly template: TemplateMutationResult;
  readonly build: TemplateBuildRecord;
  readonly fileId: string;
  readonly sha256: string;
  readonly archiveBytes: number;
}

/**
 * Runs the Sandbox API v2 split Dockerfile + build-context upload flow:
 * 1. Validates inputs and Dockerfile, honors `.dockerignore` when packing `contextDir` into <=512 MiB `.tar.gz`.
 * 2. Creates the template without `build` (producing an initial `waiting` build).
 * 3. Initializes staging upload (`POST /templates/{id}/files`), uploads the `.tar.gz` through `HttpTransport`, and waits for `ready`.
 * 4. Rewrites relative `COPY`/`ADD` instructions to `contextDestination` and starts the build.
 */
export async function createTemplateFromDockerfileDir(
  client: SandboxClient,
  input: CreateTemplateFromDockerfileDirInput,
): Promise<DockerfileTemplateBuildResult> {
  // Validate template parameters and Dockerfile before packing up to 512 MiB of disk.
  assertValidTemplateCreateParams(input.name, input.idempotencyKey);

  const destination = input.contextDestination ?? "/tmp/gmi-build-context";
  const dockerfilePath = path.join(input.contextDir, input.dockerfileName ?? "Dockerfile");
  const rawDockerfile = await fs.readFile(dockerfilePath, "utf8");
  const rewrittenDockerfile = rewriteDockerfileContextPaths(rawDockerfile, destination);

  let ignoreFn: ((rel: string) => boolean) | undefined;
  try {
    const diText = await fs.readFile(path.join(input.contextDir, ".dockerignore"), "utf8");
    ignoreFn = createDockerignoreMatcher(diText);
  } catch (err) {
    if (!isEnoent(err)) {
      throw err;
    }
  }

  const packed = await packDirectoryToTarGz(input.contextDir, {
    maxUnpackedBytes: input.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES,
    ignore: ignoreFn,
    escapingSymlinks: input.escapingSymlinks ?? "error",
  });

  const created = await client.templates.create({
    name: input.name,
    resources: input.resources,
    idempotencyKey: input.idempotencyKey,
    idcName: input.idcName,
    description: input.description,
    labels: input.labels,
    signal: input.signal,
  });

  if (!created.buildId) {
    throw new GmiError("Split template creation did not return an initial buildId");
  }

  const uploadInit = await client.templates.files.initUpload(created.id, {
    name: "context.tar.gz",
    contentType: "application/gzip",
    sha256: packed.sha256,
    sizeBytes: packed.gzipped.byteLength,
    signal: input.signal,
  });

  let uploadUrl: URL;
  try {
    uploadUrl = new URL(uploadInit.upload.url);
  } catch (cause) {
    throw new ValidationError(`Invalid staging upload URL: "${uploadInit.upload.url}"`, { cause });
  }
  if (uploadUrl.protocol !== "http:" && uploadUrl.protocol !== "https:") {
    throw new ValidationError(`Unsupported staging upload URL scheme: ${uploadUrl.protocol}`);
  }

  const rawMethod = (uploadInit.upload.method || "PUT").toUpperCase() as HttpMethod;
  if (!ALLOWED_UPLOAD_METHODS.has(rawMethod)) {
    throw new ValidationError(`Unsupported staging upload HTTP method: ${rawMethod}`);
  }

  const normalizedHeaders = new Headers(uploadInit.upload.headers);
  if (!normalizedHeaders.has("content-type")) {
    normalizedHeaders.set("content-type", "application/gzip");
  }
  const uploadHeaders: Record<string, string> = {};
  normalizedHeaders.forEach((value, key) => {
    uploadHeaders[key] = value;
  });

  const stagingTransport = client.sandboxes.transport.withOverrides({
    fetch: input.fetch,
    maxRetries: 0,
  });

  try {
    await stagingTransport.request({
      method: rawMethod,
      url: uploadUrl.toString(),
      headers: uploadHeaders,
      body: packed.gzipped,
      signal: input.signal,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw new TransportError(
        `Template build context staging upload failed with HTTP ${err.statusCode}`,
        { phase: "write", cause: err },
      );
    }
    throw err;
  }

  const waitSignal = combineAbortSignals(input.signal, input.waitOptions?.signal);
  await client.templates.files.waitUntilReady(created.id, uploadInit.id, {
    ...input.waitOptions,
    signal: waitSignal,
  });

  const build = await client.templates.builds.start(
    created.id,
    created.buildId,
    {
      source: {
        type: "dockerfile",
        dockerfile: rewrittenDockerfile,
      },
      defaultUser: input.defaultUser,
      envs: input.envs,
      buildTimeoutSec: input.buildTimeoutSec,
      startCmd: input.startCmd,
      readyCmd: input.readyCmd,
      fileContext: {
        fileId: uploadInit.id,
        destination,
      },
    },
    { signal: input.signal },
  );

  return {
    template: created,
    build,
    fileId: uploadInit.id,
    sha256: packed.sha256,
    archiveBytes: packed.gzipped.byteLength,
  };
}
