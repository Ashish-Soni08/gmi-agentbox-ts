import type { AgentSlug } from "../core/brands.js";
import { NotFoundError } from "../core/errors.js";
import type { AgentBoxClient } from "./client.js";
import type { AgentBoxSandbox } from "./sandboxes.js";
import type { AgentBoxWaitOptions, LaunchSandboxInput } from "./types.js";

async function safeDelete(sandbox: AgentBoxSandbox): Promise<void> {
  try {
    await sandbox.delete();
  } catch (err) {
    if (err instanceof NotFoundError) {
      return;
    }
    throw err;
  }
}

export interface DisposableAgentBoxSandbox extends AsyncDisposable {
  readonly sandbox: AgentBoxSandbox;
  dispose(): Promise<void>;
}

export async function withAgentBoxSandbox<T>(
  client: AgentBoxClient,
  agentSlug: AgentSlug | string,
  input: LaunchSandboxInput,
  fn: (sandbox: AgentBoxSandbox) => Promise<T>,
  waitOptions?: AgentBoxWaitOptions,
): Promise<T> {
  const sandbox = await client.sandboxes.launch(agentSlug, input);
  let hasPrimaryError = false;
  let result: T;

  try {
    await sandbox.waitUntilRunning(waitOptions);
    result = await fn(sandbox);
  } catch (err) {
    hasPrimaryError = true;
    throw err;
  } finally {
    if (hasPrimaryError) {
      try {
        await safeDelete(sandbox);
      } catch {
        // Preserve primary error
      }
    } else {
      await safeDelete(sandbox);
    }
  }

  return result;
}

export async function openAgentBoxSandbox(
  client: AgentBoxClient,
  agentSlug: AgentSlug | string,
  input: LaunchSandboxInput,
  waitOptions?: AgentBoxWaitOptions,
): Promise<DisposableAgentBoxSandbox> {
  const sandbox = await client.sandboxes.launch(agentSlug, input);
  try {
    await sandbox.waitUntilRunning(waitOptions);
  } catch (err) {
    try {
      await safeDelete(sandbox);
    } catch {
      // Preserve primary wait error
    }
    throw err;
  }

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await safeDelete(sandbox);
  };

  return {
    sandbox,
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
