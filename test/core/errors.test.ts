import { describe, expect, it } from "vitest";
import {
  ApiError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  ExecutionUserNotFoundError,
  ExecutionUserNotSupportedError,
  GoneError,
  InsufficientStorageError,
  NotFoundError,
  NotSupportedError,
  PermissionDeniedError,
  RangeNotSatisfiableError,
  RateLimitError,
  RequestCanceledError,
  RequestTooLargeError,
  SandboxQuotaExceededError,
  ServerError,
  StaleIdempotencyKeyError,
  TemplateBuildCapacityExceededError,
  UnprocessableEntityError,
  UnsupportedMediaTypeError,
  isNotSupportedError,
  isServerError,
  parseAgentBoxV1Error,
  parseSandboxV2Error,
} from "../../src/index.js";

const enc = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));

describe("Sandbox v2 error parser", () => {
  it("maps every HTTP status code to the right subclass", () => {
    const cases: Array<[number, new (...args: never[]) => ApiError]> = [
      [400, BadRequestError],
      [401, AuthenticationError],
      [403, PermissionDeniedError],
      [404, NotFoundError],
      [409, ConflictError],
      [410, GoneError],
      [413, RequestTooLargeError],
      [415, UnsupportedMediaTypeError],
      [416, RangeNotSatisfiableError],
      [422, UnprocessableEntityError],
      [429, RateLimitError],
      [499, RequestCanceledError],
      [501, NotSupportedError],
      [507, InsufficientStorageError],
      [500, ServerError],
      [503, ServerError],
    ];

    for (const [status, Ctor] of cases) {
      const err = parseSandboxV2Error(status, enc({ code: "Test.Code", message: "boom" }));
      expect(err).toBeInstanceOf(Ctor);
      expect(err.statusCode).toBe(status);
      expect(err.code).toBe("Test.Code");
    }
  });

  it("distinguishes 501 NotSupportedError from ServerError and keeps 507 as ServerError subclass", () => {
    const notSupported = parseSandboxV2Error(501, enc({ code: "not_supported_by_runtime" }));
    expect(isNotSupportedError(notSupported)).toBe(true);
    expect(isServerError(notSupported)).toBe(false);

    const diskFull = parseSandboxV2Error(507, enc({ code: "Storage.Full", message: "No space" }));
    expect(diskFull).toBeInstanceOf(InsufficientStorageError);
    expect(isServerError(diskFull)).toBe(true);
  });

  it("maps specific v2 dotted error codes to domain subclasses and preserves requestId/traceId", () => {
    const userNotFound = parseSandboxV2Error(
      400,
      enc({
        code: "Execution.UserNotFound",
        message: "unknown user",
        request_id: "req-1",
        trace_id: "tr-1",
        details: { user: "ghost" },
      }),
    );
    expect(userNotFound).toBeInstanceOf(ExecutionUserNotFoundError);
    expect(userNotFound).toBeInstanceOf(BadRequestError);
    expect(userNotFound.requestId).toBe("req-1");
    expect(userNotFound.traceId).toBe("tr-1");
    expect(userNotFound.details).toEqual({ user: "ghost" });

    expect(
      parseSandboxV2Error(400, enc({ code: "Execution.UserNotSupported", message: "nope" })),
    ).toBeInstanceOf(ExecutionUserNotSupportedError);
    expect(
      parseSandboxV2Error(409, enc({ code: "Sandbox.IdempotentKeyConsumed", message: "stale" })),
    ).toBeInstanceOf(StaleIdempotencyKeyError);
    expect(
      parseSandboxV2Error(429, enc({ code: "Resource.QuotaExceeded", message: "quota" })),
    ).toBeInstanceOf(SandboxQuotaExceededError);
    expect(
      parseSandboxV2Error(429, enc({ code: "Template.BuildCapacityExceeded", message: "busy" })),
    ).toBeInstanceOf(TemplateBuildCapacityExceededError);
  });

  it("falls back to 'Request failed' on plain text or empty error bodies", () => {
    const plain = parseSandboxV2Error(502, new TextEncoder().encode("<html>bad gateway</html>"));
    expect(plain).toBeInstanceOf(ServerError);
    expect(plain.code).toBe("");
    expect(plain.message).toBe("Request failed (status=502)");

    const empty = parseSandboxV2Error(404, new Uint8Array(0));
    expect(empty).toBeInstanceOf(NotFoundError);
    expect(empty.code).toBe("");
  });
});

describe("AgentBox v1 error parser", () => {
  it("follows exact Go/Python SDK precedence between code, error, and message", () => {
    // Both code and error -> code wins, message falls back to error if message missing
    const withCode = parseAgentBoxV1Error(
      409,
      enc({ code: "snapshot_not_ready", error: "conflict", message: "still creating" }),
    );
    expect(withCode.code).toBe("snapshot_not_ready");
    expect(withCode.message).toContain("still creating");

    // Only error + message -> error becomes code
    const withErrorAndMessage = parseAgentBoxV1Error(
      400,
      enc({ error: "invalid_timeout", message: "must be >= 60" }),
    );
    expect(withErrorAndMessage.code).toBe("invalid_timeout");
    expect(withErrorAndMessage.message).toBe("invalid_timeout: must be >= 60 (status=400)");

    // Only error -> code and message are both error (no duplication in formatted Error.message)
    const onlyError = parseAgentBoxV1Error(410, enc({ error: "build_logs_expired" }));
    expect(onlyError).toBeInstanceOf(GoneError);
    expect(onlyError.code).toBe("build_logs_expired");
    expect(onlyError.message).toBe("build_logs_expired (status=410)");

    // Non-string values ignored
    const nonString = parseAgentBoxV1Error(500, enc({ error: 123, message: null }));
    expect(nonString.code).toBe("");
    expect(nonString.message).toBe("Request failed (status=500)");
  });
});
