import { TransportError, WaitTimeoutError } from "./errors.js";
import { defaultSleep } from "./http.js";

export type PollStep<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false; readonly state?: string | undefined };

export interface PollOptions<T> {
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
  readonly resource: string;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly check: () => Promise<PollStep<T>>;
}

export async function pollUntil<T>(options: PollOptions<T>): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + options.timeoutMs;

  for (;;) {
    if (options.signal?.aborted) {
      throw new TransportError(`Polling aborted while waiting for ${options.resource}`, {
        phase: null,
        cause: options.signal.reason,
      });
    }
    const step = await options.check();
    if (step.done) {
      return step.value;
    }

    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      const stateSuffix = step.state ? ` (last state: "${step.state}")` : "";
      throw new WaitTimeoutError(
        `Timed out waiting for ${options.resource} after ${options.timeoutMs}ms${stateSuffix}`,
        { resource: options.resource, lastState: step.state },
      );
    }

    const delayMs = Math.min(options.pollIntervalMs, remainingMs);
    await sleep(delayMs, options.signal);
  }
}
