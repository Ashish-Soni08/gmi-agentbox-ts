import fs from "node:fs/promises";
import path from "node:path";
import { GmiError, TransportError, ValidationError } from "../core/errors.js";
import type { FetchLike } from "../core/http.js";
import type { SandboxClient } from "../sandbox/client.js";
import type {
  ResourceSelection,
  SandboxDefaultUser,
  TemplateBuildRecord,
  TemplateMutationResult,
  WaitOptions,
} from "../sandbox/types.js";
import { createDockerignoreMatcher, rewriteDockerfileContextPaths } from "./dockerignore.js";
import { DEFAULT_MAX_UNPACKED_BYTES, packDirectoryToTarGz } from "./tar.js";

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
 * 1. Reads Dockerfile and honors `.dockerignore` when packing `contextDir` into <=512 MiB `.tar.gz`.
 * 2. Creates the template without `build` (producing an initial `waiting` build).
 * 3. Initializes staging upload (`POST /templates/{id}/files`), PUTs the `.tar.gz`, and waits for `ready`.
 * 4. Rewrites relative `COPY`/`ADD` instructions to `contextDestination` and starts the build.
 */
export async function createTemplateFromDockerfileDir(
  client: SandboxClient,
  input: CreateTemplateFromDockerfileDirInput,
): Promise<DockerfileTemplateBuildResult> {
  const dockerfilePath = path.join(input.contextDir, input.dockerfileName ?? "Dockerfile");
  const rawDockerfile = await fs.readFile(dockerfilePath, "utf8");

  let ignoreFn: ((rel: string) => boolean) | undefined;
  try {
    const diText = await fs.readFile(path.join(input.contextDir, ".dockerignore"), "utf8");
    ignoreFn = createDockerignoreMatcher(diText);
  } catch {
    // No .dockerignore present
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

  const uploadUrl = new URL(uploadInit.upload.url);
  if (uploadUrl.protocol !== "http:" && uploadUrl.protocol !== "https:") {
    throw new ValidationError(`Unsupported staging upload URL scheme: ${uploadUrl.protocol}`);
  }

  const fetchImpl = input.fetch ?? globalThis.fetch;
  const uploadResp = await fetchImpl(uploadInit.upload.url, {
    method: uploadInit.upload.method || "PUT",
    headers: {
      "Content-Type": "application/gzip",
      ...uploadInit.upload.headers,
    },
    body: packed.gzipped as unknown as BodyInit,
    ...(input.signal ? { signal: input.signal } : {}),
  });

  if (!uploadResp.ok) {
    throw new TransportError(
      `Template build context staging upload failed with HTTP ${uploadResp.status}`,
      { phase: "write" },
    );
  }

  await client.templates.files.waitUntilReady(created.id, uploadInit.id, {
    ...input.waitOptions,
    signal: input.signal ?? input.waitOptions?.signal,
  });

  const destination = input.contextDestination ?? "/tmp/gmi-build-context";
  const rewrittenDockerfile = rewriteDockerfileContextPaths(rawDockerfile, destination);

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
