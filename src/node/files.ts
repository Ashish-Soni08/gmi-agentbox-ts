import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GmiError } from "../core/errors.js";
import { validateSandboxPath } from "../core/validation.js";
import type { ConnectedSandbox } from "../sandbox/sandboxes.js";
import type {
  FileDownloadResult,
  FileReadOptions,
  FileUploadEntry,
  FileWriteOptions,
} from "../sandbox/types.js";
import { createDockerignoreMatcher } from "./dockerignore.js";
import { DEFAULT_MAX_UNPACKED_BYTES, packDirectoryToTarGz } from "./tar.js";

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { readonly code?: unknown }).code === "ENOENT"
  );
}

export async function uploadFileFromPath(
  sandbox: ConnectedSandbox,
  localPath: string,
  remotePath: string,
  options?: FileWriteOptions,
): Promise<readonly FileUploadEntry[]> {
  const bytes = await fs.readFile(localPath);
  const filename = options?.filename ?? path.basename(localPath);
  return sandbox.files.write(
    remotePath,
    new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    { ...options, filename },
  );
}

export async function downloadFileToPath(
  sandbox: ConnectedSandbox,
  remotePath: string,
  localPath: string,
  options?: FileReadOptions,
): Promise<FileDownloadResult> {
  const result = await sandbox.files.download(remotePath, options);
  await fs.mkdir(path.dirname(localPath), { recursive: true });
  await fs.writeFile(localPath, result.content);
  return result;
}

export interface UploadTreeOptions {
  readonly maxUnpackedBytes?: number | undefined;
  readonly ignore?: ((relativePosixPath: string) => boolean) | undefined;
  readonly useDockerignore?: boolean | undefined;
  readonly escapingSymlinks?: "error" | "skip" | undefined;
  readonly username?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface UploadTreeResult {
  readonly remoteDir: string;
  readonly fileCount: number;
  readonly unpackedBytes: number;
  readonly archiveBytes: number;
  readonly skippedSymlinks: readonly string[];
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Packs a local directory into a `.tar.gz` archive (enforcing the 512 MiB unpacked limit and
 * symlink escape/cycle guards), uploads it to a temporary sandbox path, extracts it into
 * `remoteDir` via `/bin/sh`, and removes the temporary archive in `finally`.
 */
export async function uploadTree(
  sandbox: ConnectedSandbox,
  localDir: string,
  remoteDir: string,
  options?: UploadTreeOptions,
): Promise<UploadTreeResult> {
  const validRemoteDir = validateSandboxPath(remoteDir);

  let ignoreFn = options?.ignore;
  if (options?.useDockerignore) {
    try {
      const dockerignoreContent = await fs.readFile(path.join(localDir, ".dockerignore"), "utf8");
      const diMatcher = createDockerignoreMatcher(dockerignoreContent);
      const userIgnore = ignoreFn;
      const combined = (rel: string): boolean =>
        diMatcher(rel) || (userIgnore ? userIgnore(rel) : false);
      Object.defineProperty(combined, "hasNegations", {
        value: diMatcher.hasNegations,
        enumerable: true,
        writable: false,
      });
      ignoreFn = combined;
    } catch (err) {
      if (!isEnoent(err)) {
        throw err;
      }
    }
  }

  const packed = await packDirectoryToTarGz(localDir, {
    maxUnpackedBytes: options?.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES,
    ignore: ignoreFn,
    escapingSymlinks: options?.escapingSymlinks ?? "error",
  });

  const tempArchive = `/tmp/.gmi-upload-${crypto.randomUUID()}.tar.gz`;
  await sandbox.files.write(tempArchive, packed.gzipped, {
    filename: path.basename(tempArchive),
    username: options?.username,
    signal: options?.signal,
  });

  try {
    const unpackCmd = `/bin/sh -c 'mkdir -p "$1" && tar -xzf "$2" -C "$1"' -- ${shellQuote(validRemoteDir)} ${shellQuote(tempArchive)}`;
    const exec = await sandbox.commands.run({
      command: unpackCmd,
      user: options?.username,
      wait: true,
      waitTimeoutSeconds: 25,
      signal: options?.signal,
    });
    const finalExec = exec.isTerminal ? exec : await exec.wait({ signal: options?.signal });
    if (finalExec.status !== "succeeded" || finalExec.exitCode !== 0) {
      throw new GmiError(
        `Failed to unpack uploaded tree into "${validRemoteDir}": status=${finalExec.status} exitCode=${String(finalExec.exitCode)} stderr=${finalExec.stderr}`,
      );
    }
  } finally {
    try {
      await sandbox.commands.run({
        command: `/bin/sh -c 'rm -f -- "$1"' -- ${shellQuote(tempArchive)}`,
        user: options?.username,
        wait: true,
        waitTimeoutSeconds: 10,
      });
    } catch {
      // Best-effort temp archive cleanup
    }
  }

  return {
    remoteDir: validRemoteDir,
    fileCount: packed.fileCount,
    unpackedBytes: packed.unpackedBytes,
    archiveBytes: packed.gzipped.byteLength,
    skippedSymlinks: packed.skippedSymlinks,
  };
}
