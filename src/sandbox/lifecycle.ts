import {
  openManagedSandbox,
  withManagedSandbox,
  type DisposableHandle,
} from "../core/lifecycle.js";
import type { SandboxClient } from "./client.js";
import type { ConnectedSandbox } from "./sandboxes.js";
import type { CreateSandboxInput, WaitOptions } from "./types.js";

export type DisposableSandbox = DisposableHandle<ConnectedSandbox>;

/**
 * Leak-proof sandbox lifecycle helper:
 * creates a sandbox, waits until `running`, runs `fn(sandbox)`, and always deletes the sandbox in `finally`.
 * 404 on cleanup is ignored; if `fn` throws, the primary error is preserved even if cleanup also fails.
 */
export function withSandbox<T>(
  client: SandboxClient,
  input: CreateSandboxInput,
  fn: (sandbox: ConnectedSandbox) => Promise<T>,
  waitOptions?: WaitOptions,
): Promise<T> {
  return withManagedSandbox(() => client.sandboxes.create(input), fn, waitOptions);
}

/**
 * Creates a sandbox, waits until `running`, and returns an `AsyncDisposable` handle
 * suitable for `await using handle = await openSandbox(client, params)`.
 */
export function openSandbox(
  client: SandboxClient,
  input: CreateSandboxInput,
  waitOptions?: WaitOptions,
): Promise<DisposableSandbox> {
  return openManagedSandbox(() => client.sandboxes.create(input), waitOptions);
}
