import { NotFoundError } from "./errors.js";

export interface ManagedSandbox<W> {
  waitUntilRunning(options?: W): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface DisposableHandle<S> extends AsyncDisposable {
  readonly sandbox: S;
  dispose(): Promise<void>;
}

async function safeDelete<W>(sandbox: ManagedSandbox<W>): Promise<void> {
  try {
    await sandbox.delete();
  } catch (err) {
    if (err instanceof NotFoundError) {
      return;
    }
    throw err;
  }
}

export async function withManagedSandbox<S extends ManagedSandbox<W>, W, T>(
  create: () => Promise<S>,
  fn: (sandbox: S) => Promise<T>,
  waitOptions?: W,
): Promise<T> {
  const sandbox = await create();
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
        // Preserve the primary error thrown by waitUntilRunning or fn.
      }
    } else {
      await safeDelete(sandbox);
    }
  }

  return result;
}

export async function openManagedSandbox<S extends ManagedSandbox<W>, W>(
  create: () => Promise<S>,
  waitOptions?: W,
): Promise<DisposableHandle<S>> {
  const sandbox = await create();
  try {
    await sandbox.waitUntilRunning(waitOptions);
  } catch (err) {
    try {
      await safeDelete(sandbox);
    } catch {
      // Preserve primary wait error.
    }
    throw err;
  }

  let disposed = false;
  let inFlight: Promise<void> | undefined;

  const dispose = (): Promise<void> => {
    if (disposed) {
      return Promise.resolve();
    }
    if (inFlight !== undefined) {
      return inFlight;
    }
    inFlight = safeDelete(sandbox).then(
      () => {
        disposed = true;
        inFlight = undefined;
      },
      (err: unknown) => {
        inFlight = undefined;
        throw err;
      },
    );
    return inFlight;
  };

  return {
    sandbox,
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}
