import { AgentBoxClient, withAgentBoxSandbox } from "../src/agentbox.js";

const client = new AgentBoxClient({
  apiKey: process.env["GMI_AGENTBOX_API_KEY"],
});

const eligibility = await client.eligibility();
console.log("Eligible:", eligibility.eligible, "Data centers:", eligibility.dataCenters);

const slug = process.env["GMI_AGENTBOX_AGENT_SLUG"] ?? "my-sandbox-agent";
const idcName = process.env["GMI_AGENTBOX_IDC_NAME"] ?? eligibility.dataCenters[0] ?? "";

const result = await withAgentBoxSandbox(
  client,
  slug,
  { idcName, timeoutSeconds: 180 },
  async (sandbox) => {
    await sandbox.uploadFile({ path: "/tmp/hello.txt", content: "hello from AgentBox v1\n" });
    const exec = await sandbox.execute({ command: "cat /tmp/hello.txt", wait: true });
    return exec.stdout;
  },
);

console.log(result);
