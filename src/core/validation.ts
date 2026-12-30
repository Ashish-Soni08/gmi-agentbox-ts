import { ValidationError } from "./errors.js";

export function isValidHeaderValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      return false;
    }
  }
  return true;
}

export function assertValidHeaderValue(value: string, label: string): string {
  if (!isValidHeaderValue(value)) {
    throw new ValidationError(`${label} contains invalid header characters`);
  }
  return value;
}

export function assertValidApiKey(rawKey: string | undefined, envVarName: string): string {
  const trimmed = (rawKey ?? "").trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`${envVarName} is required (pass apiKey or set ${envVarName})`);
  }
  return assertValidHeaderValue(trimmed, "apiKey");
}

export function assertValidBaseUrl(rawUrl: string, label = "baseUrl"): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (cause) {
    throw new ValidationError(`${label} is not a valid URL: ${rawUrl}`, { cause });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(
      `${label} must use http: or https: scheme, got "${parsed.protocol}"`,
    );
  }
  return rawUrl.replace(/\/+$/, "");
}

export function originOf(url: URL): string {
  const protocol = url.protocol.toLowerCase();
  const port = url.port || (protocol === "https:" ? "443" : "80");
  return `${protocol}//${url.hostname.toLowerCase()}:${port}`;
}

export function validateSandboxPath(sandboxPath: string): string {
  if (sandboxPath.length === 0) {
    throw new ValidationError("Sandbox path must be a non-empty absolute path");
  }
  if (sandboxPath.includes("\0")) {
    throw new ValidationError(`Sandbox path must not contain NUL bytes: "${sandboxPath}"`);
  }
  if (!sandboxPath.startsWith("/")) {
    throw new ValidationError(`Sandbox path must be absolute: "${sandboxPath}"`);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(sandboxPath);
  } catch (cause) {
    throw new ValidationError(`Invalid URL encoding in sandbox path: "${sandboxPath}"`, { cause });
  }
  if (decoded.includes("\0")) {
    throw new ValidationError(`Sandbox path must not contain NUL bytes: "${sandboxPath}"`);
  }
  if (!decoded.startsWith("/")) {
    throw new ValidationError(`Sandbox path must be absolute: "${sandboxPath}"`);
  }
  for (const segment of sandboxPath.split("/")) {
    if (segment === "." || segment === "..") {
      throw new ValidationError(
        `Sandbox path must not contain "." or ".." segments: "${sandboxPath}"`,
      );
    }
  }
  for (const segment of decoded.split("/")) {
    if (segment === "." || segment === "..") {
      throw new ValidationError(
        `Sandbox path must not contain "." or ".." segments: "${sandboxPath}"`,
      );
    }
  }
  return sandboxPath;
}

export function encodePathSegment(segment: string, label: string): string {
  if (typeof segment !== "string" || segment.trim().length === 0) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  return encodeURIComponent(segment);
}

export function assertPositiveInteger(
  value: number,
  label: string,
  min = 1,
  max = Number.MAX_SAFE_INTEGER,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(`${label} must be an integer between ${min} and ${max}, got ${value}`);
  }
}

export interface MetadataLimits {
  readonly maxKeys: number;
  readonly maxKeyBytes: number;
  readonly maxValueBytes: number;
  readonly keyPattern?: RegExp;
  readonly reservedKeys?: readonly string[];
}

export function validateMetadata(
  metadata: Readonly<Record<string, string>>,
  limits: MetadataLimits,
): void {
  const entries = Object.entries(metadata);
  if (entries.length > limits.maxKeys) {
    throw new ValidationError(
      `metadata has ${entries.length} keys, exceeding maximum of ${limits.maxKeys}`,
    );
  }
  const encoder = new TextEncoder();
  const reserved = new Set(limits.reservedKeys ?? []);
  for (const [key, value] of entries) {
    if (reserved.has(key)) {
      throw new ValidationError(`metadata key "${key}" is reserved`);
    }
    if (limits.keyPattern && !limits.keyPattern.test(key)) {
      throw new ValidationError(`metadata key "${key}" does not match required format`);
    }
    const keyBytes = encoder.encode(key).byteLength;
    if (keyBytes === 0 || keyBytes > limits.maxKeyBytes) {
      throw new ValidationError(
        `metadata key "${key}" byte length (${keyBytes}) must be between 1 and ${limits.maxKeyBytes}`,
      );
    }
    const valBytes = encoder.encode(value).byteLength;
    if (valBytes > limits.maxValueBytes) {
      throw new ValidationError(
        `metadata value for "${key}" byte length (${valBytes}) exceeds maximum of ${limits.maxValueBytes}`,
      );
    }
  }
}

export function extractFilenameFromContentDisposition(
  headerValue: string | null,
  fallbackPath: string,
): string {
  if (headerValue) {
    for (const part of headerValue.split(";")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      if (key === "filename*") {
        const raw = part.slice(idx + 1).trim();
        const utf8Idx = raw.toLowerCase().indexOf("utf-8''");
        if (utf8Idx !== -1) {
          try {
            const decoded = decodeURIComponent(raw.slice(utf8Idx + 7));
            if (decoded.length > 0) return decoded;
          } catch {
            // Fall through to plain filename parsing
          }
        }
      }
      if (key === "filename") {
        const value = part.slice(idx + 1).trim().replace(/^"(.*)"$/, "$1");
        if (value.length > 0) return value;
      }
    }
  }
  const normalized = fallbackPath.replace(/\/+$/, "");
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) || "file" : normalized || "file";
}
