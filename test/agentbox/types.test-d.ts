import { describe, expectTypeOf, it } from "vitest";
import type {
  Agent,
  AgentBoxClient,
  AgentBoxSandbox,
  AgentId,
  AgentSlug,
  SandboxId,
  StreamEvent,
} from "../../src/agentbox.js";

describe("AgentBox v1 compile-time invariants", () => {
  it("isolates branded identifiers across AgentId, AgentSlug, and SandboxId", () => {
    const acceptSlug = (_slug: AgentSlug): void => {};
    const acceptAgentId = (_id: AgentId): void => {};

    const sbId = "task-1" as SandboxId;
    const slug = "my-agent" as AgentSlug;

    // @ts-expect-error SandboxId cannot be assigned to AgentSlug
    acceptSlug(sbId);

    // @ts-expect-error AgentSlug cannot be assigned to AgentId
    acceptAgentId(slug);
  });

  it("types stream() as AsyncIterable<StreamEvent> and agent collections cleanly", () => {
    expectTypeOf<ReturnType<AgentBoxSandbox["stream"]>>().toEqualTypeOf<
      AsyncIterable<StreamEvent>
    >();
    expectTypeOf<ReturnType<AgentBoxClient["agents"]["get"]>>().toEqualTypeOf<Promise<Agent>>();
  });
});
