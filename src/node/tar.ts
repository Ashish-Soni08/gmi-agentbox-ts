import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { ValidationError } from "../core/errors.js";

export const DEFAULT_MAX_UNPACKED_BYTES = 512 * 1024 * 1024; // 512 MiB

export interface PackDirectoryOptions {
  readonly maxUnpackedBytes?: number | undefined;
  readonly ignore?: ((relativePosixPath: string) => boolean) | undefined;
  /**
   * How to handle symlinks pointing outside `rootDir` or creating directory cycles.
   * - `"error"` (default): throw ValidationError
   * - `"skip"`: omit escaping/cyclic symlinks from the archive
   */
  readonly escapingSymlinks?: "error" | "skip" | undefined;
}

export interface PackedArchive {
  readonly gzipped: Uint8Array;
  readonly sha256: string;
  readonly unpackedBytes: number;
  readonly fileCount: number;
  readonly skippedSymlinks: readonly string[];
}

interface PendingDirHeader {
  readonly relPosix: string;
  readonly mode: number;
  readonly mtimeMs: number;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(length - 1, "0");
  buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function splitUstarName(posixPath: string): { readonly name: string; readonly prefix: string } {
  const trySplit = (candidate: string): { readonly name: string; readonly prefix: string } | null => {
    if (Buffer.byteLength(candidate, "utf8") <= 100) {
      return { name: candidate, prefix: "" };
    }

    for (
      let slashIdx = candidate.lastIndexOf("/");
      slashIdx > 0;
      slashIdx = candidate.lastIndexOf("/", slashIdx - 1)
    ) {
      const name = candidate.slice(slashIdx + 1);
      const nameBytes = Buffer.byteLength(name, "utf8");
      if (nameBytes === 0) {
        continue; // Skip trailing "/" on directory entries
      }
      if (nameBytes > 100) {
        break; // Moving further left only makes `name` longer
      }
      const prefix = candidate.slice(0, slashIdx);
      if (Buffer.byteLength(prefix, "utf8") <= 155) {
        return { name, prefix };
      }
    }
    return null;
  };

  const direct = trySplit(posixPath);
  if (direct !== null) {
    return direct;
  }
  // For typeFlag "5" directory entries, the trailing "/" is optional in POSIX ustar.
  if (posixPath.endsWith("/")) {
    const trimmed = trySplit(posixPath.slice(0, -1));
    if (trimmed !== null) {
      return trimmed;
    }
  }

  throw new ValidationError(`Archive path exceeds POSIX ustar length limits: "${posixPath}"`);
}

function buildUstarHeader(entry: {
  readonly posixPath: string;
  readonly size: number;
  readonly mode: number;
  readonly mtimeSec: number;
  readonly typeFlag: "0" | "5";
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitUstarName(entry.posixPath);

  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, entry.mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.size);
  writeOctal(header, 136, 12, entry.mtimeSec);
  header.fill(0x20, 148, 156); // checksum field filled with spaces during computation
  header.write(entry.typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix.length > 0) {
    header.write(prefix, 345, 155, "utf8");
  }

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i]!;
  }
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function isWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

export async function packDirectoryToTarGz(
  rootDir: string,
  options?: PackDirectoryOptions,
): Promise<PackedArchive> {
  const maxUnpackedBytes = options?.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES;
  const escapingPolicy = options?.escapingSymlinks ?? "error";
  const ignoreHasNegations = Boolean(
    (options?.ignore as { readonly hasNegations?: boolean } | undefined)?.hasNegations,
  );
  const rootReal = await fs.realpath(rootDir);

  const gzip = zlib.createGzip();
  const sha256Hash = crypto.createHash("sha256");
  const gzChunks: Buffer[] = [];
  let streamError: unknown = undefined;

  const gzipDone = new Promise<void>((resolve, reject) => {
    gzip.on("data", (chunk: Buffer) => {
      sha256Hash.update(chunk);
      gzChunks.push(chunk);
    });
    gzip.on("end", resolve);
    gzip.on("error", (err) => {
      streamError = err;
      reject(err);
    });
  });
  // Prevent unhandled rejection if we abort early during walk().
  gzipDone.catch(() => {});

  const writeChunk = async (buf: Buffer): Promise<void> => {
    if (streamError !== undefined) {
      throw streamError;
    }
    if (!gzip.write(buf)) {
      await once(gzip, "drain");
    }
  };

  const emittedDirs = new Set<string>();
  const skippedSymlinks: string[] = [];
  let unpackedBytes = 0;
  let fileCount = 0;

  async function emitDirHeader(dir: PendingDirHeader): Promise<void> {
    if (emittedDirs.has(dir.relPosix)) {
      return;
    }
    emittedDirs.add(dir.relPosix);
    await writeChunk(
      buildUstarHeader({
        posixPath: `${dir.relPosix}/`,
        size: 0,
        mode: dir.mode || 0o755,
        mtimeSec: Math.floor(dir.mtimeMs / 1000),
        typeFlag: "5",
      }),
    );
  }

  async function appendFile(
    diskPath: string,
    relPosix: string,
    stat: { readonly size: number; readonly mode: number; readonly mtimeMs: number },
    pendingDirs: readonly PendingDirHeader[],
  ): Promise<void> {
    unpackedBytes += stat.size;
    if (unpackedBytes > maxUnpackedBytes) {
      throw new ValidationError(
        `Unpacked archive size (${unpackedBytes} bytes) exceeds limit of ${maxUnpackedBytes} bytes`,
      );
    }

    for (const dir of pendingDirs) {
      await emitDirHeader(dir);
    }

    const content = await fs.readFile(diskPath);
    await writeChunk(
      buildUstarHeader({
        posixPath: relPosix,
        size: content.byteLength,
        mode: stat.mode || 0o644,
        mtimeSec: Math.floor(stat.mtimeMs / 1000),
        typeFlag: "0",
      }),
    );
    await writeChunk(content);
    const remainder = content.byteLength % 512;
    if (remainder !== 0) {
      await writeChunk(Buffer.alloc(512 - remainder, 0));
    }
    fileCount += 1;
  }

  async function enterDirectory(
    targetDir: string,
    targetReal: string,
    relPosix: string,
    stat: { readonly mode: number; readonly mtimeMs: number },
    ignored: boolean,
    ancestors: ReadonlySet<string>,
    pendingDirs: readonly PendingDirHeader[],
  ): Promise<void> {
    if (ancestors.has(targetReal)) {
      if (escapingPolicy === "skip") {
        skippedSymlinks.push(relPosix);
        return;
      }
      throw new ValidationError(`Cyclic symlink detected in archive: "${relPosix}"`);
    }

    const nextAncestors = new Set(ancestors);
    nextAncestors.add(targetReal);
    const dirHeader: PendingDirHeader = {
      relPosix,
      mode: stat.mode,
      mtimeMs: stat.mtimeMs,
    };

    if (ignored) {
      await walk(targetDir, relPosix, nextAncestors, [...pendingDirs, dirHeader]);
    } else {
      for (const dir of pendingDirs) {
        await emitDirHeader(dir);
      }
      await emitDirHeader(dirHeader);
      await walk(targetDir, relPosix, nextAncestors, []);
    }
  }

  async function walk(
    currentDir: string,
    relDirPosix: string,
    ancestors: ReadonlySet<string>,
    pendingDirs: readonly PendingDirHeader[],
  ): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPosix = relDirPosix.length > 0 ? `${relDirPosix}/${entry.name}` : entry.name;
      const ignored = options?.ignore?.(relPosix) ?? false;

      if (ignored && !ignoreHasNegations) {
        continue;
      }

      const lstat = await fs.lstat(fullPath);

      if (lstat.isSymbolicLink()) {
        if (ignored && !ignoreHasNegations) {
          continue;
        }
        let targetReal: string;
        try {
          targetReal = await fs.realpath(fullPath);
        } catch {
          if (ignored) {
            continue;
          }
          if (escapingPolicy === "skip") {
            skippedSymlinks.push(relPosix);
            continue;
          }
          throw new ValidationError(`Dangling or unreadable symlink in archive: "${relPosix}"`);
        }

        if (!isWithinRoot(rootReal, targetReal)) {
          if (ignored) {
            continue;
          }
          if (escapingPolicy === "skip") {
            skippedSymlinks.push(relPosix);
            continue;
          }
          throw new ValidationError(
            `Symlink "${relPosix}" resolves outside root directory "${rootDir}"`,
          );
        }

        const targetStat = await fs.stat(targetReal);
        if (targetStat.isFile()) {
          if (!ignored) {
            await appendFile(targetReal, relPosix, targetStat, pendingDirs);
          }
        } else if (targetStat.isDirectory()) {
          await enterDirectory(
            targetReal,
            targetReal,
            relPosix,
            targetStat,
            ignored,
            ancestors,
            pendingDirs,
          );
        }
        continue;
      }

      if (lstat.isDirectory()) {
        const dirReal = await fs.realpath(fullPath);
        await enterDirectory(fullPath, dirReal, relPosix, lstat, ignored, ancestors, pendingDirs);
      } else if (lstat.isFile() && !ignored) {
        await appendFile(fullPath, relPosix, lstat, pendingDirs);
      }
    }
  }

  try {
    await walk(rootReal, "", new Set([rootReal]), []);
    // POSIX tar EOF marker: two 512-byte zero blocks
    await writeChunk(Buffer.alloc(1024, 0));
    gzip.end();
    await gzipDone;
  } catch (err) {
    gzip.destroy();
    throw err;
  }

  const gzBuffer = Buffer.concat(gzChunks);
  const sha256 = sha256Hash.digest("hex");

  return {
    gzipped: new Uint8Array(gzBuffer.buffer, gzBuffer.byteOffset, gzBuffer.byteLength),
    sha256,
    unpackedBytes,
    fileCount,
    skippedSymlinks,
  };
}
