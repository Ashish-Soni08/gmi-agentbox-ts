import { describe, expect, it } from "vitest";
import {
  AgentBoxClient,
  SandboxClient,
  ValidationError,
  validateSandboxPath,
} from "../../src/index.js";

describe("Security & input validation", () => {
  it("rejects API keys with control characters, CR, LF, or DEL at construction", () => {
    expect(() => new SandboxClient({ apiKey: "bad\r\nX-Injected: 1" })).toThrow(ValidationError);
    expect(() => new SandboxClient({ apiKey: "bad\x00key" })).toThrow(ValidationError);
    expect(() => new SandboxClient({ apiKey: "bad\x7fkey" })).toThrow(ValidationError);
    expect(() => new AgentBoxClient({ apiKey: "bad\nkey" })).toThrow(ValidationError);
  });

  it("rejects non-http(s) baseUrl schemes", () => {
    expect(
      () => new SandboxClient({ apiKey: "k", baseUrl: "ftp://console.gmicloud.ai/api/v2" }),
    ).toThrow(ValidationError);
    expect(
      () => new AgentBoxClient({ apiKey: "k", baseUrl: "file:///etc/passwd" }),
    ).toThrow(ValidationError);
  });

  it("validates sandbox paths against relative paths, traversal, and bad URL encoding", () => {
    expect(validateSandboxPath("/workspace/hello.py")).toBe("/workspace/hello.py");
    expect(validateSandboxPath("/tmp/a..b/file.txt")).toBe("/tmp/a..b/file.txt");

    expect(() => validateSandboxPath("")).toThrow(ValidationError);
    expect(() => validateSandboxPath("workspace/hello.py")).toThrow(ValidationError);
    expect(() => validateSandboxPath("/workspace/../etc/passwd")).toThrow(ValidationError);
    expect(() => validateSandboxPath("/workspace/./file")).toThrow(ValidationError);
    expect(() => validateSandboxPath("/workspace/%2e%2e/etc/passwd")).toThrow(ValidationError);
    expect(() => validateSandboxPath("/workspace/%ZZ/file")).toThrow(ValidationError);
    expect(() => validateSandboxPath("%2Fetc/passwd")).toThrow(ValidationError);
    expect(() => validateSandboxPath("/tmp/a\x00b")).toThrow(ValidationError);
    expect(() => validateSandboxPath("/tmp/a%00b")).toThrow(ValidationError);
  });
});
