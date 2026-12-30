import { NotFoundError } from "../core/errors.js";
import type { SandboxClient } from "./client.js";
import type { ConnectedSandbox } from "./sandboxes.js";
import type { CreateSandboxInput, WaitOptions } from "./types.js";

async function safeDeleteSandbox(sandbox: ConnectedSandbox): Promise<void> {
  try {
    await sandbox.delete();
  } catch (err) {
    if (err instanceof NotFoundError) {
      return;
    }
    throw err;
  }
}

export interface DisposableSandbox extends AsyncDisposable {
  readonly sandbox: ConnectedSandbox;
  dispose(): Promise<void>;
}

/**
 * Leak-proof sandbox lifecycle helper:
 * creates a sandbox, waits until `running`, runs `fn(sandbox)`, and always deletes the sandbox in `finally`.
 * 404 on cleanup is ignored; if `fn` throws, the primary error is preserved even if cleanup also fails.
 */
export async function withSandbox<T>(
  client: SandboxClient,
  input: CreateSandboxInput,
  fn: (sandbox: ConnectedSandbox) => Promise<T>,
  waitOptions?: WaitOptions,
): Promise<T> {
  const sandbox = await client.sandboxes.create(input);
  let primaryError: unknown = undefined;
  let hasPrimaryError = false;
  let result: T;

  try {
    await sandbox.waitUntilRunning(waitOptions);
    result = await fn(sandbox);
  } catch (err) {
    primaryError = err;
    hasPrimaryError = true;
    throw err;
  } finally {
    if (hasPrimaryError) {
      try {
        await safeDeleteSandbox(sandbox);
      } catch {
        // Preserve the primary error thrown by waitUntilRunning or fn.
      }
    } else {
      await safeDeleteSandbox(sandbox);
    }
  }

  void primaryError;
  return result;
}

/**
 * Creates a sandbox, waits until `running`, and returns an `AsyncDisposable` handle
 * suitable for `await using handle = await openSandbox(client, params)`.
 */
export async function openSandbox(
  client: SandboxClient,
  input: CreateSandboxInput,
  waitOptions?: WaitOptions,
): Promise<DisposableSandbox> {
  const sandbox = await client.sandboxes.create(input);
  try {
    await sandbox.waitUntilRunning(waitOptions);
  } catch (err) {
    try {
      await safeDeleteSandbox(sandbox);
    } catch {
      // Preserve primary wait error.
    }
    throw err;
  }

  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await safeDeleteSandbox(sandbox);
  };

  return {
    sandbox,
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
