import { ValidationError } from "../core/errors.js";

export interface DockerignoreRule {
  readonly negated: boolean;
  readonly pattern: string;
  readonly segments: readonly string[];
}

export interface DockerignoreMatcher {
  (relativePath: string): boolean;
  readonly hasNegations: boolean;
}

function normalizePosix(p: string): string {
  const cleaned = p
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (cleaned === ".") return "";
  return cleaned.startsWith("./") ? cleaned.slice(2) : cleaned;
}

function collapsePatternSegments(pattern: string): readonly string[] {
  const raw = pattern.split("/");
  const out: string[] = [];
  for (const seg of raw) {
    if (seg.length === 0 || seg === ".") continue;
    const normalizedSeg = /^\*\*+$/.test(seg) ? "**" : seg;
    if (normalizedSeg === "**" && out[out.length - 1] === "**") {
      continue;
    }
    out.push(normalizedSeg);
  }
  return out;
}

/**
 * Linear-time single-segment wildcard matcher (`*` = 0+ chars, `?` = 1 char).
 */
function matchSegment(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starPi = -1;
  let starTi = 0;

  while (ti < text.length) {
    const pch = pi < pattern.length ? pattern[pi] : undefined;
    if (pch === "*") {
      while (pi < pattern.length && pattern[pi] === "*") {
        pi += 1;
      }
      starPi = pi - 1;
      starTi = ti;
    } else if (pch === "?" || pch === text[ti]) {
      pi += 1;
      ti += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starTi += 1;
      ti = starTi;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

/**
 * Linear-time path-segment glob matcher (`**` = 0+ path segments).
 * Never backtracks exponentially even on adversarial repeated double-star patterns.
 */
function matchPathSegments(
  patSegs: readonly string[],
  pathSegs: readonly string[],
): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = 0;

  while (si < pathSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === "**") {
      starPi = pi;
      pi += 1;
      starSi = si;
    } else if (pi < patSegs.length && matchSegment(patSegs[pi]!, pathSegs[si]!)) {
      pi += 1;
      si += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }

  while (pi < patSegs.length && patSegs[pi] === "**") {
    pi += 1;
  }
  return pi === patSegs.length;
}

function ruleMatchesSegments(
  ruleSegments: readonly string[],
  pathSegments: readonly string[],
): boolean {
  if (ruleSegments.length === 0) return false;
  // Trailing "**" matches both the exact path and any descendant under a matched directory.
  const prefixSegments =
    ruleSegments[ruleSegments.length - 1] === "**"
      ? ruleSegments
      : [...ruleSegments, "**"];
  return matchPathSegments(prefixSegments, pathSegments);
}

export function parseDockerignore(content: string): readonly DockerignoreRule[] {
  const rules: DockerignoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    let negated = false;
    let body = trimmed;
    if (body.startsWith("!")) {
      negated = true;
      body = body.slice(1).trim();
      if (body.length === 0) continue;
    }
    const normalized = normalizePosix(body);
    if (normalized.length === 0) continue;

    const segments = collapsePatternSegments(normalized);
    if (segments.length === 0) continue;

    rules.push({
      negated,
      pattern: normalized,
      segments,
    });
  }
  return rules;
}

/**
 * Creates a linear-time Docker-compatible `.dockerignore` matcher.
 * Evaluates rules top-to-bottom (last matching rule wins, `!` negates).
 * Root-relative patterns like `*.log` match root files only, while `**\/*.log` matches at any depth.
 */
export function createDockerignoreMatcher(content: string): DockerignoreMatcher {
  const rules = parseDockerignore(content);
  const hasNegations = rules.some((rule) => rule.negated);

  const matcher = ((relativePath: string): boolean => {
    const normalized = normalizePosix(relativePath);
    if (normalized.length === 0) return false;
    const pathSegments = normalized.split("/");

    let ignored = false;
    for (const rule of rules) {
      if (ruleMatchesSegments(rule.segments, pathSegments)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }) as DockerignoreMatcher;

  Object.defineProperty(matcher, "hasNegations", {
    value: hasNegations,
    enumerable: true,
    writable: false,
  });

  return matcher;
}

function isRemoteUrl(src: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(src);
}

function parseHeredocDelimiter(token: string): string | null {
  const match = /^<<-?(['"]?)([A-Za-z0-9_.-]+)\1$/.exec(token);
  return match ? match[2]! : null;
}

function rewriteContextSource(src: string, cleanCtx: string): string {
  if (isRemoteUrl(src) || parseHeredocDelimiter(src) !== null) {
    return src;
  }
  const slashNorm = src.replace(/\\/g, "/");
  for (const seg of slashNorm.split("/")) {
    if (seg === "..") {
      throw new ValidationError(`Dockerfile COPY/ADD source path escapes build context: "${src}"`);
    }
  }
  const rel = normalizePosix(src);
  return rel.length === 0 ? cleanCtx : `${cleanCtx}/${rel}`;
}

function rewriteCopyOrAddLine(
  line: string,
  cleanCtx: string,
): { readonly rewritten: string; readonly heredocDelimiters: readonly string[] } {
  const match = /^(\s*)(COPY|ADD)(\s+)(.+)$/i.exec(line);
  if (!match) {
    return { rewritten: line, heredocDelimiters: [] };
  }
  const [, indent, instr, ws, rest] = match;
  if (!rest) {
    return { rewritten: line, heredocDelimiters: [] };
  }

  let cursor = rest.trimStart();
  const flags: string[] = [];

  while (cursor.startsWith("--")) {
    const spaceIdx = cursor.search(/\s/);
    const flag = spaceIdx === -1 ? cursor : cursor.slice(0, spaceIdx);
    if (flag.toLowerCase().startsWith("--from=")) {
      return { rewritten: line, heredocDelimiters: [] };
    }
    flags.push(flag);
    cursor = spaceIdx === -1 ? "" : cursor.slice(spaceIdx).trimStart();
  }

  if (cursor.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cursor) as unknown;
    } catch {
      return { rewritten: line, heredocDelimiters: [] };
    }
    if (!Array.isArray(parsed) || parsed.length < 2 || !parsed.every((x) => typeof x === "string")) {
      return { rewritten: line, heredocDelimiters: [] };
    }
    const items = parsed as string[];
    const dest = items[items.length - 1]!;
    const heredocDelimiters: string[] = [];
    const sources = items.slice(0, -1).map((src) => {
      const delim = parseHeredocDelimiter(src);
      if (delim !== null) heredocDelimiters.push(delim);
      return rewriteContextSource(src, cleanCtx);
    });
    const rebuiltJson = JSON.stringify([...sources, dest]);
    const prefix = flags.length > 0 ? `${flags.join(" ")} ` : "";
    return {
      rewritten: `${indent}${instr}${ws}${prefix}${rebuiltJson}`,
      heredocDelimiters,
    };
  }

  const pathArgs = cursor.length > 0 ? cursor.trim().split(/\s+/) : [];
  if (pathArgs.length < 2) {
    return { rewritten: line, heredocDelimiters: [] };
  }

  const dest = pathArgs[pathArgs.length - 1]!;
  const heredocDelimiters: string[] = [];
  const sources = pathArgs.slice(0, -1).map((src) => {
    const delim = parseHeredocDelimiter(src);
    if (delim !== null) heredocDelimiters.push(delim);
    return rewriteContextSource(src, cleanCtx);
  });

  const rebuilt = [...flags, ...sources, dest].join(" ");
  return {
    rewritten: `${indent}${instr}${ws}${rebuilt}`,
    heredocDelimiters,
  };
}

/**
 * Rewrites relative COPY/ADD source paths in a Dockerfile to resolve under `contextDir`
 * (handling line continuations, JSON-array form, heredocs, `--from=`, URLs, and rejecting `..` escapes).
 */
export function rewriteDockerfileContextPaths(dockerfile: string, contextDir: string): string {
  const cleanCtx = contextDir.replace(/\/+$/, "");
  const rawLines = dockerfile.split(/\r?\n/);
  const output: string[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const current = rawLines[i]!;
    if (!/^\s*(COPY|ADD)\s+/i.test(current)) {
      output.push(current);
      continue;
    }

    // Unfold backslash line continuations belonging to this COPY/ADD instruction.
    let logical = current;
    while (/\\\s*$/.test(logical) && i + 1 < rawLines.length) {
      logical = logical.replace(/\\\s*$/, "");
      i += 1;
      let nextLine = rawLines[i]!;
      while (/^\s*#/.test(nextLine) && i + 1 < rawLines.length) {
        i += 1;
        nextLine = rawLines[i]!;
      }
      logical = `${logical} ${nextLine.trimStart()}`;
    }

    const { rewritten, heredocDelimiters } = rewriteCopyOrAddLine(logical, cleanCtx);
    output.push(rewritten);

    // Copy any heredoc body lines verbatim until each closing delimiter line.
    for (const delim of heredocDelimiters) {
      while (i + 1 < rawLines.length) {
        i += 1;
        const bodyLine = rawLines[i]!;
        output.push(bodyLine);
        if (bodyLine.trim() === delim) {
          break;
        }
      }
    }
  }

  return output.join("\n");
}
