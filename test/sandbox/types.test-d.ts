import { describe, expectTypeOf, it } from "vitest";
import type {
  ConnectedSandbox,
  ControlPlaneToken,
  CreateSandboxInput,
  DataPlaneToken,
  EgressConfig,
  ExecutionData,
  ExecutionResult,
  Sandbox,
  SandboxClient,
  SandboxId,
  ShellControlInput,
  SnapshotId,
} from "../../src/sandbox.js";

describe("Sandbox v2 compile-time invariants", () => {
  it("prevents illegal CreateSandboxInput states (templateId XOR snapshotId)", () => {
    const okFromTemplate: CreateSandboxInput = { templateId: "tpl-1", product: "small" };
    const okFromSnapshot: CreateSandboxInput = { snapshotId: "snap-1" };
    expectTypeOf(okFromTemplate).toMatchTypeOf<CreateSandboxInput>();
    expectTypeOf(okFromSnapshot).toMatchTypeOf<CreateSandboxInput>();

    // @ts-expect-error cannot pass both templateId and snapshotId
    const badBoth: CreateSandboxInput = { templateId: "tpl-1", snapshotId: "snap-1" };
    void badBoth;

    // @ts-expect-error cannot pass product when creating from snapshotId
    const badSnapshotProduct: CreateSandboxInput = { snapshotId: "snap-1", product: "small" };
    void badSnapshotProduct;
  });

  it("prevents passing allowlists when egress is disabled", () => {
    const off: EgressConfig = { enabled: false };
    const on: EgressConfig = { enabled: true, allowedHostnames: ["pypi.org"] };
    void off;
    void on;

    // @ts-expect-error allowedHostnames forbidden when enabled is false
    const bad: EgressConfig = { enabled: false, allowedHostnames: ["pypi.org"] };
    void bad;
  });

  it("prevents passing cols/rows with shell close action", () => {
    const resize: ShellControlInput = { action: "resize", cols: 80, rows: 24 };
    const close: ShellControlInput = { action: "close" };
    void resize;
    void close;

    // @ts-expect-error cols/rows not allowed on close
    const badClose: ShellControlInput = { action: "close", cols: 80, rows: 24 };
    void badClose;
  });

  it("enforces branded ID and token isolation", () => {
    const acceptSnapshot = (_id: SnapshotId): void => {};
    const acceptControlToken = (_tok: ControlPlaneToken): void => {};

    const sbId = "sb-1" as SandboxId;
    const dpTok = "dp-1" as DataPlaneToken;

    // @ts-expect-error SandboxId cannot be assigned to SnapshotId
    acceptSnapshot(sbId);

    // @ts-expect-error DataPlaneToken cannot be assigned to ControlPlaneToken
    acceptControlToken(dpTok);
  });

  it("forbids data-plane access on unconnected Sandbox", () => {
    const useUnconnected = (sb: Sandbox, connected: ConnectedSandbox): void => {
      void connected.commands;
      void connected.files;
      void connected.shell;

      // @ts-expect-error Sandbox from get()/list() has no .commands until .connect()
      void sb.commands;
      // @ts-expect-error Sandbox from get()/list() has no .files until .connect()
      void sb.files;
      // @ts-expect-error Sandbox from get()/list() has no .shell until .connect()
      void sb.shell;
    };
    void useUnconnected;
    expectTypeOf<ReturnType<SandboxClient["sandboxes"]["get"]>>().toEqualTypeOf<Promise<Sandbox>>();
    expectTypeOf<ReturnType<SandboxClient["sandboxes"]["create"]>>().toEqualTypeOf<
      Promise<ConnectedSandbox>
    >();
  });

  it("narrows ExecutionData and ExecutionResult directly by status and preserves ConnectedSandbox on pause/resume", () => {
    const checkData = (exec: ExecutionData): void => {
      if (exec.status === "succeeded") {
        expectTypeOf(exec.exitCode).toEqualTypeOf<number>();
      } else if (exec.status === "running") {
        expectTypeOf(exec.exitCode).toEqualTypeOf<null>();
      }
    };
    const checkHandle = (exec: ExecutionResult): void => {
      if (exec.status === "succeeded") {
        expectTypeOf(exec.exitCode).toEqualTypeOf<number>();
      } else if (exec.status === "running") {
        expectTypeOf(exec.exitCode).toEqualTypeOf<null>();
      }
      if (exec.isSucceeded()) {
        expectTypeOf(exec.exitCode).toEqualTypeOf<number>();
      }
    };
    void checkData;
    void checkHandle;

    expectTypeOf<ReturnType<ConnectedSandbox["pause"]>>().toEqualTypeOf<Promise<ConnectedSandbox>>();
    expectTypeOf<ReturnType<ConnectedSandbox["resume"]>>().toEqualTypeOf<Promise<ConnectedSandbox>>();
    expectTypeOf<ReturnType<ConnectedSandbox["refresh"]>>().toEqualTypeOf<Promise<ConnectedSandbox>>();
    expectTypeOf<ReturnType<ConnectedSandbox["waitUntilRunning"]>>().toEqualTypeOf<Promise<ConnectedSandbox>>();
  });
});
