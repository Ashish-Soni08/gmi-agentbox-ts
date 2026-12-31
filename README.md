# `gmi-agentbox` (`gmi-agentbox-ts`)

[![npm version](https://img.shields.io/npm/v/gmi-agentbox.svg)](https://www.npmjs.com/package/gmi-agentbox)

Zero-runtime-dependency TypeScript/Node 20+ SDK for **GMI Cloud Sandbox API v2** and **GMI Cloud AgentBox API v1**.

GMI Cloud provides official Python (`gmi-sandbox-sdk`, `gmi-agentbox-sdk`) and Go (`GMISWE/agentbox-sdk-go`) SDKs for isolated cloud sandboxes. `gmi-agentbox` brings the same capabilities to TypeScript and Node.js with compile-time state safety, branded identifiers, leak-proof lifecycle helpers, and dual ESM + CJS exports.

## Features

- **Zero runtime dependencies** — uses standard Web APIs (`fetch`, `Headers`, `FormData`, `Blob`, `URL`, `AbortSignal`, `ReadableStream`) across Node 20+, Bun, Deno, and Edge runtimes.
- **Dual modular surfaces** (never merged behind leaky flags):
  - **`SandboxClient`** (`gmi-agentbox` / `gmi-agentbox/sandbox`): Complete client for **GMI Sandbox API v2** (`https://console.gmicloud.ai/api/v2` control plane + per-sandbox `https://{sandbox_key}.{domain}` data plane) — sandboxes, commands, files with RFC 7233 `Range`/`206` support, HTTP PTY shell lifecycle + zero-dep binary-frame WebSocket adapter, snapshots, templates/builds/logs/context uploads, egress policy updates, product catalog, and org quotas.
  - **`AgentBoxClient`** (`gmi-agentbox` / `gmi-agentbox/agentbox`): 1:1 parity client for **GMI AgentBox API v1** (`https://api.gmi-serving.com/v1/agents`) — eligibility, IDCs, products, agent deployments (with one-time `generatedApiKey` preservation across `refresh`/`update`), template builds and logs, sandboxes, command execution, file upload/download, pause/resume, Server-Sent Events (`stream()`), snapshots, and JSON-frame WebSocket shell adapter.
  - **Node.js helpers** (`gmi-agentbox/node`): `uploadFileFromPath`, `downloadFileToPath`, `uploadTree` (512 MiB unpacked limit, `.dockerignore`, symlink escape guard, temp archive cleanup), and `createTemplateFromDockerfileDir` (split Dockerfile + context upload flow).
- **Compile-time safety**:
  - `Sandbox` (from `get`/`list`) vs. `ConnectedSandbox` (from `create`/`connect`) makes calling `.commands`, `.files`, or `.shell` before `.connect()` a compile-time error.
  - Discriminated unions prevent invalid combinations (`templateId` XOR `snapshotId`, `egress: { enabled: false }` vs. allowlist, `shell.control` resize vs. close, `ExecutionData` narrowing by `status`).
  - Branded IDs and tokens (`SandboxId`, `SandboxKey`, `TemplateId`, `SnapshotId`, `ControlPlaneToken`, `DataPlaneToken`, etc.) prevent cross-domain mixups.
- **Transport security & reliability**:
  - Strictly separates control-plane (`Authorization: Bearer`) and data-plane (`X-Access-Token`) credentials.
  - Manual redirect loop (max 5 hops, `http:`/`https:` scheme guard) that strips `Authorization`, `Cookie`, and `X-Access-Token` on cross-origin redirects.
  - Validates absolute sandbox paths (including URL-decoded `.` / `..` traversal checks) and header values at the boundary.
  - Safe transport retry matrix (never retries `DELETE` on read timeouts; never retries `501 NotSupportedError`).
- **Leak-proof resource cleanup**: `withSandbox`, `openSandbox` (`await using` / `Symbol.asyncDispose`), `withAgentBoxSandbox`, and `openAgentBoxSandbox`.

## Requirements

- Node.js **20.0.0** or later (or any runtime with Web-Standard `fetch`, `FormData`, `Blob`, `AbortSignal.timeout`, and `AbortSignal.any`).

## Installation

```bash
npm install gmi-agentbox
```

Or install directly from source on GitHub (`prepare` automatically builds `dist/` during installation):

```bash
npm install github:Ashish-Soni08/gmi-agentbox-ts
```

Subpath imports:

- `gmi-agentbox` — root exports (`SandboxClient`, `AgentBoxClient`, lifecycle helpers, errors, types)
- `gmi-agentbox/sandbox` — Sandbox API v2 client and types
- `gmi-agentbox/agentbox` — AgentBox API v1 client and types
- `gmi-agentbox/node` — Node.js filesystem and Dockerfile context helpers (`node:fs`, `node:zlib`, `node:crypto`)

## Authentication

Obtain an API key from the [GMI Cloud Console](https://console.gmicloud.ai) (**Compute → Access → API Keys**) and export it as an environment variable (never hardcode keys in source control):

- **Sandbox API v2:** `GMI_SANDBOX_API_KEY` (optional: `GMI_SANDBOX_IDC_NAME`, `GMI_SANDBOX_BASE_URL`)
- **AgentBox API v1:** `GMI_AGENTBOX_API_KEY` (optional: `GMI_AGENTBOX_BASE_URL`)

## Quickstart: Sandbox API v2 (`SandboxClient`)

```ts
import { SandboxClient, withSandbox } from "gmi-agentbox";

const client = new SandboxClient({
  // Defaults to process.env.GMI_SANDBOX_API_KEY
  apiKey: process.env.GMI_SANDBOX_API_KEY,
  // Optional; defaults to process.env.GMI_SANDBOX_IDC_NAME
  defaultIdcName: process.env.GMI_SANDBOX_IDC_NAME,
});

// Always deletes the sandbox in `finally` (even if your callback throws)
const output = await withSandbox(
  client,
  {
    templateId: "tpl-python-312",
    timeoutSeconds: 300,
    egress: { enabled: true, allowedHostnames: ["pypi.org", "*.pythonhosted.org"] },
    idempotencyKey: "run-42",
  },
  async (sandbox) => {
    await sandbox.files.write("/workspace/hello.py", 'print("hello from GMI")\n');

    const exec = await sandbox.commands.run({
      command: "python3 /workspace/hello.py",
      cwd: "/workspace",
      wait: true,
      waitTimeoutSeconds: 25,
    });

    if (exec.status === "succeeded") {
      return exec.stdout;
    }
    throw new Error(`Command failed with status=${exec.status}`);
  },
);

console.log(output);
```

### Explicit `AsyncDisposable` cleanup (`await using`)

```ts
import { SandboxClient, openSandbox } from "gmi-agentbox/sandbox";

const client = new SandboxClient();

await using handle = await openSandbox(client, {
  templateId: "tpl-python-312",
  timeoutSeconds: 180,
});

const result = await handle.sandbox.commands.run({ command: "uname -a", wait: true });
console.log(result.stdout);
// Sandbox is deleted automatically when leaving scope.
```

### Pause, Resume, Egress Policy & Snapshots (Sandbox API v2)

In Sandbox API v2, `pause()` preserves disk, memory, and running processes. After `resume()`, wait until `running` and call `connect()` to obtain a fresh data-plane connection:

```ts
await sandbox.pause();
await sandbox.waitUntilPaused();

await sandbox.resume({ timeoutSeconds: 300 });
await sandbox.waitUntilRunning();
const reconnected = await sandbox.connect({ timeoutSeconds: 300 });

await reconnected.updateEgressPolicy({
  allowedHostnames: ["api.github.com"],
  allowedCidrs: [],
});

const snapshot = await reconnected.createSnapshot({ name: "post-setup" });
await snapshot.waitUntilReady();

// Launch a new sandbox directly from the snapshot
const clone = await client.sandboxes.create({ snapshotId: snapshot.id });
```

### Interactive PTY Shell (HTTP Lifecycle + Zero-Dep WebSocket Adapter)

```ts
const launch = await sandbox.shell.launch();
if (launch.status === "ready") {
  // Pass any WebSocket constructor supporting `{ headers }` (e.g. `ws`)
  const session = await sandbox.shell.attach({
    connectUrl: launch.connectUrl,
    WebSocket: MyWebSocket,
  });
  session.onData((chunk) => process.stdout.write(chunk));
  session.send("ls -la\n");
  await sandbox.shell.resize({ cols: 120, rows: 40 });
  session.close();
  await sandbox.shell.close();
}
```

## Quickstart: AgentBox API v1 (`AgentBoxClient`)

```ts
import { AgentBoxClient, withAgentBoxSandbox } from "gmi-agentbox/agentbox";

const client = new AgentBoxClient({
  // Defaults to process.env.GMI_AGENTBOX_API_KEY
  apiKey: process.env.GMI_AGENTBOX_API_KEY,
});

const eligibility = await client.eligibility();
const idcs = await client.idcs.list({ runtime: "sandbox" });

const output = await withAgentBoxSandbox(
  client,
  "my-agent-slug",
  { idcName: idcs[0]?.idcId ?? "", timeoutSeconds: 180 },
  async (sandbox) => {
    await sandbox.uploadFile({ path: "/tmp/input.txt", content: "hello\n" });
    const exec = await sandbox.execute({ command: "cat /tmp/input.txt", wait: true });

    // Consume Server-Sent Events status stream
    const controller = new AbortController();
    for await (const event of sandbox.stream({ signal: controller.signal })) {
      console.log(event.event, event.data);
      break;
    }
    return exec.stdout;
  },
);

console.log(output);
```

## Node.js Filesystem & Dockerfile Helpers (`gmi-agentbox/node`)

```ts
import { SandboxClient } from "gmi-agentbox";
import {
  createTemplateFromDockerfileDir,
  downloadFileToPath,
  uploadFileFromPath,
  uploadTree,
} from "gmi-agentbox/node";

// Upload a local directory respecting .dockerignore (<= 512 MiB unpacked, symlink escape guard)
await uploadTree(sandbox, "./my-app", "/workspace/app", { useDockerignore: true });

// Upload / download single files on disk
await uploadFileFromPath(sandbox, "./data.csv", "/workspace/data.csv");
await downloadFileToPath(sandbox, "/workspace/out.json", "./out.json");

// Split Dockerfile + build-context template build flow
const client = new SandboxClient();
const buildRes = await createTemplateFromDockerfileDir(client, {
  name: "my-custom-env",
  contextDir: "./docker-context",
  resources: { type: "preset", product: "gmi.sandbox.small" },
  idempotencyKey: "tpl-custom-1",
});
```

## Error Handling

All errors extend `GmiError`. HTTP errors extend `ApiError` with `.statusCode`, `.code`, `.kind`, `.requestId`, `.traceId`, and `.details`:

- `BadRequestError` (`ExecutionUserNotFoundError`, `ExecutionUserNotSupportedError`)
- `AuthenticationError`, `PermissionDeniedError`, `NotFoundError`
- `ConflictError` (`StaleIdempotencyKeyError`), `GoneError`, `UnprocessableEntityError`
- `RequestTooLargeError`, `UnsupportedMediaTypeError`, `RangeNotSatisfiableError`, `RequestCanceledError`
- `RateLimitError` (`SandboxQuotaExceededError`, `TemplateBuildCapacityExceededError`)
- `NotSupportedError` (HTTP `501` — distinct from `ServerError`, never auto-retried)
- `ServerError` (`InsufficientStorageError` for HTTP `507`)
- `TransportError`, `WaitTimeoutError`, `TerminalStateError`, `ProtocolError`, `ValidationError`

## Billing & Cleanup Reminder

Running GMI Cloud sandboxes consume Console credits continuously. Always delete temporary sandboxes when finished—prefer `withSandbox(...)`, `openSandbox(...)`, or explicit `try / finally` blocks with short `timeoutSeconds` values.

## Verification Status & Running Tests

### Offline Verification (Verified)

All offline unit, behavioral HTTP (against real local `node:http` servers), compile-time type tests (`*.test-d.ts`), dual ESM+CJS builds, and package export checks (`publint` and `@arethetypeswrong/cli`) pass locally:

```bash
npm run typecheck
npm run test:all
npm run build
npm run check:pkg
```

### Live GMI Cloud Verification (Ready to Run)

An end-to-end live verification script is included at `scripts/verify-live.ts` (hard 180s server-side TTL, `try / finally` + `SIGINT`/`SIGTERM` cleanup, and post-run 0-leak audit). Run it once your API keys are configured:

```bash
GMI_SANDBOX_API_KEY="your-key" \
GMI_SANDBOX_IDC_NAME="your-idc" \
npm run verify:live
```

Optionally export `GMI_SANDBOX_TEMPLATE_ID` (to target a specific ready template) and `GMI_AGENTBOX_API_KEY` (to also exercise AgentBox API v1 discovery).

## Releasing

1. Bump `version` in `package.json` (and sync `package-lock.json`) and document changes in [`CHANGELOG.md`](./CHANGELOG.md).
2. Commit and push to `main`, then create and push a matching version tag (`git tag vX.Y.Z && git push origin vX.Y.Z`).
3. `.github/workflows/release.yml` verifies the build and tests across Node 20 and 22, confirms the tag matches `package.json`, publishes to npm with provenance, and creates a GitHub Release. Manual dry runs are available via **Actions → Release → Run workflow** (`dry_run: true`).

## License

MIT — see [LICENSE](./LICENSE).
