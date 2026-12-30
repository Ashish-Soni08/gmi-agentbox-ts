export type ApiErrorKind =
  | "api_error"
  | "bad_request"
  | "authentication"
  | "permission_denied"
  | "not_found"
  | "conflict"
  | "gone"
  | "request_too_large"
  | "unsupported_media_type"
  | "range_not_satisfiable"
  | "unprocessable"
  | "rate_limit"
  | "request_canceled"
  | "not_supported"
  | "server_error";

export type TransportErrorPhase = "connect" | "write" | "read" | null;

export interface ApiErrorOptions {
  readonly kind: ApiErrorKind;
  readonly statusCode: number;
  readonly message: string;
  readonly code: string;
  readonly requestId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
  readonly cause?: unknown;
}

export class GmiError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
  }
}

export class ValidationError extends GmiError {}

export class ProtocolError extends GmiError {}

export class TransportError extends GmiError {
  readonly phase: TransportErrorPhase;

  constructor(
    message: string,
    options?: { readonly phase?: TransportErrorPhase; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.phase = options?.phase ?? null;
  }
}

export class WaitTimeoutError extends GmiError {
  readonly resource: string | undefined;
  readonly lastState: string | undefined;

  constructor(
    message: string,
    options?: { readonly resource?: string | undefined; readonly lastState?: string | undefined },
  ) {
    super(message);
    this.resource = options?.resource;
    this.lastState = options?.lastState;
  }
}

export class TerminalStateError extends GmiError {
  readonly state: string;
  readonly statusReason: string | undefined;
  readonly deletion: Readonly<Record<string, unknown>> | undefined;

  constructor(
    message: string,
    options: {
      readonly state: string;
      readonly statusReason?: string | undefined;
      readonly deletion?: Readonly<Record<string, unknown>> | undefined;
    },
  ) {
    super(message);
    this.state = options.state;
    this.statusReason = options.statusReason;
    this.deletion = options.deletion;
  }
}

function formatApiErrorMessage(code: string, message: string, statusCode: number): string {
  if (code.length > 0 && code !== message) {
    return `${code}: ${message} (status=${statusCode})`;
  }
  return `${message} (status=${statusCode})`;
}

export class ApiError extends GmiError {
  readonly kind: ApiErrorKind;
  readonly statusCode: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly traceId: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(options: ApiErrorOptions) {
    super(
      formatApiErrorMessage(options.code, options.message, options.statusCode),
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.kind = options.kind;
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.requestId = options.requestId;
    this.traceId = options.traceId;
    this.details = options.details;
  }
}

export class BadRequestError extends ApiError {}
export class ExecutionUserNotFoundError extends BadRequestError {}
export class ExecutionUserNotSupportedError extends BadRequestError {}
export class AuthenticationError extends ApiError {}
export class PermissionDeniedError extends ApiError {}
export class NotFoundError extends ApiError {}
export class ConflictError extends ApiError {}
export class StaleIdempotencyKeyError extends ConflictError {}
export class GoneError extends ApiError {}
export class RequestTooLargeError extends ApiError {}
export class UnsupportedMediaTypeError extends ApiError {}
export class RangeNotSatisfiableError extends ApiError {}
export class UnprocessableEntityError extends ApiError {}
export class RateLimitError extends ApiError {}
export class SandboxQuotaExceededError extends RateLimitError {}
export class TemplateBuildCapacityExceededError extends RateLimitError {}
export class RequestCanceledError extends ApiError {}
export class NotSupportedError extends ApiError {}
export class ServerError extends ApiError {}
export class InsufficientStorageError extends ServerError {}

export function assertNever(value: never): never {
  throw new GmiError(`Unexpected value: ${String(value)}`);
}

export function errorKindForStatus(statusCode: number): ApiErrorKind {
  switch (statusCode) {
    case 400:
      return "bad_request";
    case 401:
      return "authentication";
    case 403:
      return "permission_denied";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 410:
      return "gone";
    case 413:
      return "request_too_large";
    case 415:
      return "unsupported_media_type";
    case 416:
      return "range_not_satisfiable";
    case 422:
      return "unprocessable";
    case 429:
      return "rate_limit";
    case 499:
      return "request_canceled";
    case 501:
      return "not_supported";
    default:
      if (statusCode >= 500) {
        return "server_error";
      }
      return "api_error";
  }
}

export function createApiError(input: {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly requestId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}): ApiError {
  const kind = errorKindForStatus(input.statusCode);
  const options: ApiErrorOptions = {
    kind,
    statusCode: input.statusCode,
    code: input.code,
    message: input.message,
    requestId: input.requestId,
    traceId: input.traceId,
    details: input.details,
  };

  switch (kind) {
    case "bad_request":
      if (input.code === "Execution.UserNotFound") {
        return new ExecutionUserNotFoundError(options);
      }
      if (input.code === "Execution.UserNotSupported") {
        return new ExecutionUserNotSupportedError(options);
      }
      return new BadRequestError(options);
    case "authentication":
      return new AuthenticationError(options);
    case "permission_denied":
      return new PermissionDeniedError(options);
    case "not_found":
      return new NotFoundError(options);
    case "conflict":
      if (input.code === "Sandbox.IdempotentKeyConsumed") {
        return new StaleIdempotencyKeyError(options);
      }
      return new ConflictError(options);
    case "gone":
      return new GoneError(options);
    case "request_too_large":
      return new RequestTooLargeError(options);
    case "unsupported_media_type":
      return new UnsupportedMediaTypeError(options);
    case "range_not_satisfiable":
      return new RangeNotSatisfiableError(options);
    case "unprocessable":
      return new UnprocessableEntityError(options);
    case "rate_limit":
      if (input.code === "Resource.QuotaExceeded") {
        return new SandboxQuotaExceededError(options);
      }
      if (input.code === "Template.BuildCapacityExceeded") {
        return new TemplateBuildCapacityExceededError(options);
      }
      return new RateLimitError(options);
    case "request_canceled":
      return new RequestCanceledError(options);
    case "not_supported":
      return new NotSupportedError(options);
    case "server_error":
      if (input.statusCode === 507) {
        return new InsufficientStorageError(options);
      }
      return new ServerError(options);
    case "api_error":
      return new ApiError(options);
    default:
      return assertNever(kind);
  }
}

function tryParseObject(bodyBytes: Uint8Array): Record<string, unknown> | null {
  if (bodyBytes.byteLength === 0) {
    return null;
  }
  try {
    const text = new TextDecoder().decode(bodyBytes);
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "";
}

function optionalObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function parseSandboxV2Error(statusCode: number, bodyBytes: Uint8Array): ApiError {
  const payload = tryParseObject(bodyBytes);
  let code = "";
  let message = "Request failed";
  let requestId: string | undefined;
  let traceId: string | undefined;
  let details: Readonly<Record<string, unknown>> | undefined;

  if (payload !== null) {
    const rawCode = nonEmptyString(payload["code"]);
    const rawError = nonEmptyString(payload["error"]);
    const rawMessage = nonEmptyString(payload["message"]);
    code = rawCode || rawError;
    message = rawMessage || rawCode || rawError || "Request failed";
    requestId = nonEmptyString(payload["request_id"]) || undefined;
    traceId = nonEmptyString(payload["trace_id"]) || undefined;
    details = optionalObject(payload["details"]);
  }

  return createApiError({
    statusCode,
    code,
    message,
    requestId,
    traceId,
    details,
  });
}

export function parseAgentBoxV1Error(statusCode: number, bodyBytes: Uint8Array): ApiError {
  const payload = tryParseObject(bodyBytes);
  let code = "";
  let message = "Request failed";
  let details: Readonly<Record<string, unknown>> | undefined;

  if (payload !== null) {
    const rawCode = nonEmptyString(payload["code"]);
    const rawError = nonEmptyString(payload["error"]);
    const rawMessage = nonEmptyString(payload["message"]);

    if (rawCode.length > 0) {
      code = rawCode;
      message = rawMessage || rawError || "Request failed";
    } else if (rawError.length > 0) {
      code = rawError;
      message = rawMessage || rawError;
    } else {
      message = rawMessage || "Request failed";
    }

    details = optionalObject(payload["details"]);
  }

  return createApiError({
    statusCode,
    code,
    message,
    details,
  });
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function isNotFoundError(error: unknown): error is NotFoundError {
  return error instanceof NotFoundError;
}

export function isConflictError(error: unknown): error is ConflictError {
  return error instanceof ConflictError;
}

export function isRateLimitError(error: unknown): error is RateLimitError {
  return error instanceof RateLimitError;
}

export function isGoneError(error: unknown): error is GoneError {
  return error instanceof GoneError;
}

export function isNotSupportedError(error: unknown): error is NotSupportedError {
  return error instanceof NotSupportedError;
}

export function isServerError(error: unknown): error is ServerError {
  return error instanceof ServerError;
}

export function isInsufficientStorageError(error: unknown): error is InsufficientStorageError {
  return error instanceof InsufficientStorageError;
}
