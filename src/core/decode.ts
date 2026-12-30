import { ProtocolError } from "./errors.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonBytes(bodyBytes: Uint8Array, context: string): unknown {
  if (bodyBytes.byteLength === 0) {
    throw new ProtocolError(`Expected JSON response body for ${context}, received empty body`);
  }
  try {
    const text = new TextDecoder().decode(bodyBytes);
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new ProtocolError(`Malformed JSON response for ${context}`, { cause });
  }
}

export function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ProtocolError(`Expected object at ${path}`);
  }
  return value;
}

export function asOptionalRecord(
  value: unknown,
  path: string,
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asRecord(value, path);
}

export function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ProtocolError(`Expected array at ${path}`);
  }
  return value;
}

export function asOptionalArray(value: unknown, path: string): unknown[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asArray(value, path);
}

export function asString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    throw new ProtocolError(`Expected string at ${path}`);
  }
  return value;
}

export function asOptionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asString(value, path);
}

export function asNullableString(value: unknown, path: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return asString(value, path);
}

export function asNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new ProtocolError(`Expected number at ${path}`);
  }
  return value;
}

export function asOptionalNumber(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asNumber(value, path);
}

export function asNullableNumber(value: unknown, path: string): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  return asNumber(value, path);
}

export function asBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    throw new ProtocolError(`Expected boolean at ${path}`);
  }
  return value;
}

export function asOptionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asBoolean(value, path);
}

export function asStringArray(value: unknown, path: string): string[] {
  const arr = asArray(value, path);
  return arr.map((item, idx) => asString(item, `${path}[${idx}]`));
}

export function asOptionalStringArray(value: unknown, path: string): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  return asStringArray(value, path);
}

export function asStringRecord(value: unknown, path: string): Record<string, string> {
  const rec = asRecord(value, path);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (v !== undefined && v !== null) {
      throw new ProtocolError(`Expected string value at ${path}.${k}`);
    }
  }
  return out;
}

export function asOptionalStringRecord(value: unknown, path: string): Record<string, string> {
  if (value === undefined || value === null) {
    return {};
  }
  return asStringRecord(value, path);
}

export function asEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  path: string,
): T[number] {
  const str = asString(value, path);
  if (!(allowed as readonly string[]).includes(str)) {
    throw new ProtocolError(
      `Unexpected enum value "${str}" at ${path} (expected one of: ${allowed.join(", ")})`,
    );
  }
  return str as T[number];
}

export function asOptionalEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  path: string,
): T[number] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return asEnum(value, allowed, path);
}

export function decodeBrand<B extends string>(
  value: unknown,
  path: string,
  brander: (raw: string) => string & { readonly __brand: B },
): string & { readonly __brand: B } {
  const raw = asString(value, path);
  if (raw.trim().length === 0) {
    throw new ProtocolError(`Expected non-empty string at ${path}`);
  }
  return brander(raw);
}

export function decodeOptionalBrand<B extends string>(
  value: unknown,
  path: string,
  brander: (raw: string) => string & { readonly __brand: B },
): (string & { readonly __brand: B }) | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const raw = asString(value, path);
  if (raw.length === 0) {
    return undefined;
  }
  if (raw.trim().length === 0) {
    throw new ProtocolError(`Expected non-empty string at ${path}`);
  }
  return brander(raw);
}
