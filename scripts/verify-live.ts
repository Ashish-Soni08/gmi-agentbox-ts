import crypto from "node:crypto";
import {
  AgentBoxClient,
  NotFoundError,
  SandboxClient,
  type ConnectedSandbox,
  type Snapshot,
  type Template,
} from "../src/index.js";

/**
 * Deterministic live E2E verification script for gmi-agentbox.
 *
 * Guardrails:
 * - Hard 180-second server-side TTL on created sandboxes (automatic reclamation even on crash)
 * - try/finally + SIGINT/SIGTERM cleanup handlers
 * - Post-run leak audit asserting 0 active sandboxes remain for this run_id
 *
 * Environment variables:
 * - GMI_SANDBOX_API_KEY (required for Sandbox API v2 suite)
 * - GMI_SANDBOX_IDC_NAME (optional; required for GET /products catalog check)
 * - GMI_SANDBOX_TEMPLATE_ID (optional; uses existing ready template if omitted)
 * - GMI_AGENTBOX_API_KEY (optional; runs AgentBox API v1 read-only discovery check when set)
 */

const HARD_TTL_SECONDS = 180;

async function verifySandboxV2(): Promise<void> {
  const apiKey = process.env["GMI_SANDBOX_API_KEY"]?.trim();
  if (!apiKey) {
    throw new Error("GMI_SANDBOX_API_KEY is required to run live Sandbox API v2 verification");
  }

  const idcName = process.env["GMI_SANDBOX_IDC_NAME"]?.trim() || undefined;
  const runId = crypto.randomUUID();
  const client = new SandboxClient({ apiKey, defaultIdcName: idcName });

  console.log(`[v2] Starting live verification run_id=${runId}`);

  // 1. Read-only discovery
  const quotas = await client.quotas.get();
  console.log(`[v2] Quotas loaded for org=${quotas.orgId} (${quotas.items.length} items)`);

  if (idcName) {
    const products = await client.products.list({ idcName });
    console.log(`[v2] Product catalog (${idcName}): ${products.length} items`);
  }

  let activeSandbox: ConnectedSandbox | undefined;
  let activeSnapshot: Snapshot | undefined;
  let tempTemplate: Template | undefined;

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    cleanupPromise = (async () => {
      const snap = activeSnapshot;
      activeSnapshot = undefined;
      if (snap) {
        try {
          await snap.delete();
          console.log(`[v2] Deleted snapshot ${snap.id}`);
        } catch (err) {
          if (!(err instanceof NotFoundError)) {
            console.error(`[v2] Failed to delete snapshot ${snap.id}:`, err);
          }
        }
      }
      const sb = activeSandbox;
      activeSandbox = undefined;
      if (sb) {
        try {
          await sb.delete();
          console.log(`[v2] Deleted sandbox ${sb.id}`);
        } catch (err) {
          if (!(err instanceof NotFoundError)) {
            console.error(`[v2] Failed to delete sandbox ${sb.id}:`, err);
          }
        }
      }
      const tpl = tempTemplate;
      tempTemplate = undefined;
      if (tpl) {
        try {
          await tpl.delete();
          console.log(`[v2] Deleted temporary template ${tpl.id}`);
        } catch (err) {
          if (!(err instanceof NotFoundError)) {
            console.error(`[v2] Failed to delete temporary template ${tpl.id}:`, err);
          }
        }
      }
    })();
    return cleanupPromise;
  };

  const onSignal = (sig: NodeJS.Signals): void => {
    console.error(`[v2] Received ${sig}, cleaning up active resources...`);
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    // Resolve templateId (or build + clean up a minimal temporary template when account has none)
    let templateId = process.env["GMI_SANDBOX_TEMPLATE_ID"]?.trim();
    if (!templateId) {
      const templates = await client.templates.list({ page: 1, pageSize: 20 });
      const ready = templates.items.find((t) => t.latestBuildStatus === "ready");
      if (ready) {
        templateId = ready.id;
        console.log(`[v2] Using existing ready template: ${templateId} (${ready.name})`);
      } else {
        const tempName = `verify_${runId.slice(0, 8)}`;
        const created = await client.templates.create({
          name: tempName,
          idcName,
          resources: { type: "preset", product: "gmi.sandbox.small" },
          build: { source: { type: "image", image: "ubuntu:22.04" } },
          idempotencyKey: `tpl-${runId}`,
        });
        console.log(`[v2] Created temporary template ${created.id} (${tempName}), waiting for build...`);
        tempTemplate = await client.templates.get(created.id);
        await tempTemplate.waitUntilReady({ timeoutMs: 300_000, pollIntervalMs: 3_000 });
        templateId = tempTemplate.id;
        console.log(`[v2] Temporary template ${templateId} is ready`);
      }
    }

    // 2. Create sandbox with hard 180s TTL + Idempotency-Key
    activeSandbox = await client.sandboxes.create({
      templateId,
      timeoutSeconds: HARD_TTL_SECONDS,
      metadata: {
        source_check: "gmi-agentbox-ts-verify",
        run_id: runId,
      },
      idempotencyKey: `verify-${runId}`,
    });
    console.log(`[v2] Created sandbox ${activeSandbox.id} (TTL=${HARD_TTL_SECONDS}s)`);

    // 3. Wait until running + file round-trip + command exec
    await activeSandbox.waitUntilRunning({ timeoutMs: 180_000, pollIntervalMs: 2_000 });
    console.log(`[v2] Sandbox ${activeSandbox.id} is running`);

    const marker = `gmi-agentbox-verify-${runId}`;
    await activeSandbox.files.write("/tmp/verify.txt", marker);
    const readBack = await activeSandbox.files.readText("/tmp/verify.txt");
    if (readBack !== marker) {
      throw new Error(`File round-trip mismatch: expected "${marker}", got "${readBack}"`);
    }
    console.log("[v2] File write/read round-trip verified");

    const exec = await activeSandbox.commands.run({
      command: "uname -a && cat /tmp/verify.txt",
      wait: true,
      waitTimeoutSeconds: 25,
    });
    const finalExec = exec.isTerminal ? exec : await exec.wait({ timeoutMs: 60_000 });
    if (finalExec.status !== "succeeded" || finalExec.exitCode !== 0 || !finalExec.stdout.includes(marker)) {
      throw new Error(
        `Command execution failed: status=${finalExec.status} exitCode=${String(finalExec.exitCode)} stderr=${finalExec.stderr}`,
      );
    }
    console.log("[v2] Command execution verified");

    // 4. Pause -> Resume -> Reconnect -> Verify file persisted
    await activeSandbox.pause();
    await activeSandbox.waitUntilPaused({ timeoutMs: 120_000, pollIntervalMs: 2_000 });
    console.log("[v2] Sandbox paused");

    await activeSandbox.resume({ timeoutSeconds: HARD_TTL_SECONDS });
    await activeSandbox.waitUntilRunning({ timeoutMs: 120_000, pollIntervalMs: 2_000 });
    activeSandbox = await activeSandbox.connect({ timeoutSeconds: HARD_TTL_SECONDS });
    const afterResume = await activeSandbox.files.readText("/tmp/verify.txt");
    if (afterResume !== marker) {
      throw new Error("File did not persist across pause/resume");
    }
    console.log("[v2] Pause/resume + reconnect verified");

    // 5. Snapshot create -> waitUntilReady -> delete
    activeSnapshot = await activeSandbox.createSnapshot({
      name: `verify-${runId.slice(0, 8)}`,
      idempotencyKey: `snap-${runId}`,
    });
    await activeSnapshot.waitUntilReady({ timeoutMs: 180_000, pollIntervalMs: 3_000 });
    console.log(`[v2] Snapshot ${activeSnapshot.id} ready`);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }

  // 6. Post-run 0-leak audit
  const remaining = await client.sandboxes.list({
    metadata: { run_id: runId },
    state: [
      "provisioning",
      "running",
      "pausing",
      "paused",
      "resuming",
      "evicting",
    ],
  });
  if (remaining.items.length > 0) {
    const ids = remaining.items.map((s) => s.id).join(", ");
    throw new Error(`Leak audit failed: active sandboxes remain for run_id=${runId}: ${ids}`);
  }
  console.log(`[v2] Leak audit passed: 0 active sandboxes remain for run_id=${runId}`);
}

async function verifyAgentBoxV1(): Promise<void> {
  const apiKey = process.env["GMI_AGENTBOX_API_KEY"]?.trim();
  if (!apiKey) {
    console.log("[v1] GMI_AGENTBOX_API_KEY not set; skipping AgentBox API v1 check");
    return;
  }

  const client = new AgentBoxClient({ apiKey });
  const elig = await client.eligibility();
  const idcs = await client.idcs.list({ runtime: "sandbox" });
  console.log(
    `[v1] Eligibility: eligible=${String(elig.eligible)} dataCenters=${elig.dataCenters.length}, sandbox IDCs=${idcs.length}`,
  );
}

async function main(): Promise<void> {
  await verifySandboxV2();
  await verifyAgentBoxV1();
  console.log("Live verification completed successfully.");
}

main().catch((err: unknown) => {
  console.error("Live verification failed:", err);
  process.exit(1);
});
