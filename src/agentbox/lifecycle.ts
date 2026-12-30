import type { AgentSlug } from "../core/brands.js";
import {
  openManagedSandbox,
  withManagedSandbox,
  type DisposableHandle,
} from "../core/lifecycle.js";
import type { AgentBoxClient } from "./client.js";
import type { AgentBoxSandbox } from "./sandboxes.js";
import type { AgentBoxWaitOptions, LaunchSandboxInput } from "./types.js";

export type DisposableAgentBoxSandbox = DisposableHandle<AgentBoxSandbox>;

export function withAgentBoxSandbox<T>(
  client: AgentBoxClient,
  agentSlug: AgentSlug | string,
  input: LaunchSandboxInput,
  fn: (sandbox: AgentBoxSandbox) => Promise<T>,
  waitOptions?: AgentBoxWaitOptions,
): Promise<T> {
  return withManagedSandbox(() => client.sandboxes.launch(agentSlug, input), fn, waitOptions);
}

export function openAgentBoxSandbox(
  client: AgentBoxClient,
  agentSlug: AgentSlug | string,
  input: LaunchSandboxInput,
  waitOptions?: AgentBoxWaitOptions,
): Promise<DisposableAgentBoxSandbox> {
  return openManagedSandbox(() => client.sandboxes.launch(agentSlug, input), waitOptions);
}
