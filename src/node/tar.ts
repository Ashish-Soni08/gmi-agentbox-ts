import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { ValidationError } from "../core/errors.js";

export const DEFAULT_MAX_UNPACKED_BYTES = 512 * 1024 * 1024; // 512 MiB

export interface PackDirectoryOptions {
  readonly maxUnpackedBytes?: number | undefined;
  readonly ignore?: ((relativePosixPath: string) => boolean) | undefined;
  /**
   * How to handle symlinks pointing outside `rootDir`.
   * - `"error"` (default): throw ValidationError
   * - `"skip"`: omit escaping symlinks from the archive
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

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(length - 1, "0");
  buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function splitUstarName(posixPath: string): { readonly name: string; readonly prefix: string } {
  const bytes = Buffer.byteLength(posixPath, "utf8");
  if (bytes <= 100) {
    return { name: posixPath, prefix: "" };
  }
  const slashIdx = posixPath.indexOf("/", posixPath.length - 100);
  if (slashIdx > 0) {
    const prefix = posixPath.slice(0, slashIdx);
    const name = posixPath.slice(slashIdx + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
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
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function packDirectoryToTarGz(
  rootDir: string,
  options?: PackDirectoryOptions,
): Promise<PackedArchive> {
  const maxUnpackedBytes = options?.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES;
  const escapingPolicy = options?.escapingSymlinks ?? "error";
  const rootReal = await fs.realpath(rootDir);

  const chunks: Buffer[] = [];
  const skippedSymlinks: string[] = [];
  let unpackedBytes = 0;
  let fileCount = 0;

  async function walk(currentDir: string, relDirPosix: string): Promise<void> {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPosix = relDirPosix.length > 0 ? `${relDirPosix}/${entry.name}` : entry.name;

      if (options?.ignore?.(relPosix)) {
        continue;
      }

      const lstat = await fs.lstat(fullPath);

      if (lstat.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = await fs.realpath(fullPath);
        } catch {
          if (escapingPolicy === "skip") {
            skippedSymlinks.push(relPosix);
            continue;
          }
          throw new ValidationError(`Dangling or unreadable symlink in archive: "${relPosix}"`);
        }

        if (!isWithinRoot(rootReal, targetReal)) {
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
          await appendFile(targetReal, relPosix, targetStat);
        } else if (targetStat.isDirectory()) {
          chunks.push(
            buildUstarHeader({
              posixPath: `${relPosix}/`,
              size: 0,
              mode: targetStat.mode || 0o755,
              mtimeSec: Math.floor(targetStat.mtimeMs / 1000),
              typeFlag: "5",
            }),
          );
          await walk(targetReal, relPosix);
        }
        continue;
      }

      if (lstat.isDirectory()) {
        chunks.push(
          buildUstarHeader({
            posixPath: `${relPosix}/`,
            size: 0,
            mode: lstat.mode || 0o755,
            mtimeSec: Math.floor(lstat.mtimeMs / 1000),
            typeFlag: "5",
          }),
        );
        await walk(fullPath, relPosix);
      } else if (lstat.isFile()) {
        await appendFile(fullPath, relPosix, lstat);
      }
    }
  }

  async function appendFile(
    diskPath: string,
    relPosix: string,
    stat: { readonly size: number; readonly mode: number; readonly mtimeMs: number },
  ): Promise<void> {
    unpackedBytes += stat.size;
    if (unpackedBytes > maxUnpackedBytes) {
      throw new ValidationError(
        `Unpacked archive size (${unpackedBytes} bytes) exceeds limit of ${maxUnpackedBytes} bytes`,
      );
    }

    const content = await fs.readFile(diskPath);
    chunks.push(
      buildUstarHeader({
        posixPath: relPosix,
        size: content.byteLength,
        mode: stat.mode || 0o644,
        mtimeSec: Math.floor(stat.mtimeMs / 1000),
        typeFlag: "0",
      }),
    );
    chunks.push(content);
    const remainder = content.byteLength % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder, 0));
    }
    fileCount += 1;
  }

  await walk(rootReal, "");
  // POSIX tar EOF marker: two 512-byte zero blocks
  chunks.push(Buffer.alloc(1024, 0));

  const tarBuffer = Buffer.concat(chunks);
  const gzBuffer = zlib.gzipSync(tarBuffer);
  const sha256 = crypto.createHash("sha256").update(gzBuffer).digest("hex");

  return {
    gzipped: new Uint8Array(gzBuffer.buffer, gzBuffer.byteOffset, gzBuffer.byteLength),
    sha256,
    unpackedBytes,
    fileCount,
    skippedSymlinks,
  };
}
