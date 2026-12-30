export interface DockerignoreRule {
  readonly negated: boolean;
  readonly pattern: string;
  readonly regex: RegExp;
  readonly dirPrefixRegex: RegExp;
}

function normalizePosix(p: string): string {
  const cleaned = p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned === ".") return "";
  return cleaned.startsWith("./") ? cleaned.slice(2) : cleaned;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // Consume consecutive stars
        while (pattern[i + 1] === "*") i += 1;
        if (pattern[i + 1] === "/") {
          // "**/": zero or more directories
          out += "(?:.*/)?";
          i += 2;
          continue;
        }
        out += ".*";
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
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

    const src = globToRegexSource(normalized);
    rules.push({
      negated,
      pattern: normalized,
      regex: new RegExp(`^${src}$`),
      dirPrefixRegex: new RegExp(`^${src}/`),
    });
  }
  return rules;
}

/**
 * Creates a Docker-compatible `.dockerignore` matcher.
 * Evaluates rules top-to-bottom (last matching rule wins, `!` negates).
 * Root-relative patterns like `*.log` match root files only, while `**\/*.log` matches at any depth.
 */
export function createDockerignoreMatcher(content: string): (relativePath: string) => boolean {
  const rules = parseDockerignore(content);
  return (relativePath: string): boolean => {
    const normalized = normalizePosix(relativePath);
    if (normalized.length === 0) return false;

    let ignored = false;
    for (const rule of rules) {
      if (rule.regex.test(normalized) || rule.dirPrefixRegex.test(normalized)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

/**
 * Rewrites relative COPY/ADD source paths in a Dockerfile to resolve under `contextDir`
 * (skipping multi-stage `COPY --from=...` and remote URL `ADD https://...` sources).
 */
export function rewriteDockerfileContextPaths(dockerfile: string, contextDir: string): string {
  const cleanCtx = contextDir.replace(/\/+$/, "");
  return dockerfile
    .split(/\r?\n/)
    .map((line) => {
      const match = /^(\s*)(COPY|ADD)(\s+)(.+)$/i.exec(line);
      if (!match) return line;
      const [, indent, instr, ws, rest] = match;
      if (!rest || rest.trimStart().startsWith("[")) {
        return line;
      }

      const tokens = rest.trim().split(/\s+/);
      const flags: string[] = [];
      let idx = 0;
      while (idx < tokens.length && tokens[idx]!.startsWith("--")) {
        const flag = tokens[idx]!;
        if (flag.toLowerCase().startsWith("--from=")) {
          return line;
        }
        flags.push(flag);
        idx += 1;
      }

      const pathArgs = tokens.slice(idx);
      if (pathArgs.length < 2) return line;

      const dest = pathArgs[pathArgs.length - 1]!;
      const sources = pathArgs.slice(0, -1).map((src) => {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(src)) {
          return src;
        }
        const rel = normalizePosix(src);
        return rel.length === 0 ? cleanCtx : `${cleanCtx}/${rel}`;
      });

      const rebuilt = [...flags, ...sources, dest].join(" ");
      return `${indent}${instr}${ws}${rebuilt}`;
    })
    .join("\n");
}
