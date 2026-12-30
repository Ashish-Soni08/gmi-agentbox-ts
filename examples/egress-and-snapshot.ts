import { SandboxClient, openSandbox } from "../src/index.js";

const client = new SandboxClient({
  apiKey: process.env["GMI_SANDBOX_API_KEY"],
});

const templateId = process.env["GMI_SANDBOX_TEMPLATE_ID"] ?? "tpl-python-312";

await using handle = await openSandbox(client, {
  templateId,
  timeoutSeconds: 300,
  egress: { enabled: true, allowedHostnames: ["pypi.org"] },
});

const { sandbox } = handle;

// Update egress allowlist at runtime
await sandbox.updateEgressPolicy({
  allowedHostnames: ["pypi.org", "api.github.com"],
  allowedCidrs: [],
});

await sandbox.files.write("/workspace/state.txt", "checkpoint-ready\n");

// Capture a durable snapshot and wait until ready
const snapshot = await sandbox.createSnapshot({ name: "demo-checkpoint" });
await snapshot.waitUntilReady();
console.log("Snapshot ready:", snapshot.id);

// Clean up snapshot before exiting scope (sandbox is deleted automatically via `await using`)
await snapshot.delete();
