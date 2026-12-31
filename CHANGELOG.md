# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0]

Initial public developer preview of `gmi-agentbox`.

### Added

- Zero-runtime-dependency TypeScript/Node.js 20+ SDK with dual ESM + CJS exports and full type definitions (`gmi-agentbox`, `gmi-agentbox/sandbox`, `gmi-agentbox/agentbox`, `gmi-agentbox/node`).
- `SandboxClient` for GMI Cloud Sandbox API v2: sandbox lifecycle (`create`, `connect`, `pause`, `resume`, `delete`), command execution, file transfer with RFC 7233 `Range`/`206` support, interactive PTY shell lifecycle and zero-dependency binary-frame WebSocket adapter, snapshots, template builds/logs/context uploads, egress policy updates, product catalog, and organization quotas.
- `AgentBoxClient` for GMI Cloud AgentBox API v1: eligibility, IDCs, products, agent deployments (preserving one-time `generatedApiKey` across `refresh`/`update`), template builds and logs, sandboxes, command execution, file upload/download, pause/resume, Server-Sent Events (`stream()`), snapshots, and JSON-frame WebSocket shell adapter.
- Node.js helpers (`gmi-agentbox/node`): `uploadFileFromPath`, `downloadFileToPath`, `uploadTree` (`.dockerignore` support, 512 MiB unpacked cap, symlink escape guard), and `createTemplateFromDockerfileDir`.
- Compile-time state safety (`Sandbox` vs. `ConnectedSandbox`), branded identifiers/tokens, strict control-plane vs. data-plane credential separation, cross-origin redirect credential stripping, typed error hierarchy (`GmiError`, `ApiError`), and leak-proof cleanup helpers (`withSandbox`, `openSandbox`, `withAgentBoxSandbox`, `openAgentBoxSandbox`).
- Automated CI checks and tag-driven npm + GitHub Release workflow.
