import { SandboxClient, withSandbox } from "../src/index.js";

const client = new SandboxClient({
  apiKey: process.env["GMI_SANDBOX_API_KEY"],
  defaultIdcName: process.env["GMI_SANDBOX_IDC_NAME"],
});

const templateId = process.env["GMI_SANDBOX_TEMPLATE_ID"] ?? "tpl-python-312";

const stdout = await withSandbox(
  client,
  {
    templateId,
    timeoutSeconds: 180,
    egress: { enabled: true, allowedHostnames: ["pypi.org", "*.pythonhosted.org"] },
  },
  async (sandbox) => {
    await sandbox.files.write("/workspace/hello.py", 'print("hello from GMI Sandbox")\n');
    const exec = await sandbox.commands.run({
      command: "python3 /workspace/hello.py",
      cwd: "/workspace",
      wait: true,
      waitTimeoutSeconds: 25,
    });
    if (exec.data.status === "succeeded") {
      return exec.data.stdout;
    }
    throw new Error(`Command failed: ${exec.status}`);
  },
);

console.log(stdout);
