import { ProtocolError, TransportError } from "./errors.js";

export interface SseEvent {
  readonly event: string;
  readonly data: unknown;
  readonly raw: string;
}

export interface SseParseOptions {
  readonly signal?: AbortSignal | undefined;
  readonly maxLineBytes?: number | undefined;
}

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB, matching agentbox-sdk-go

function decodeEventPayload(rawData: string): unknown {
  if (rawData.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(rawData) as unknown;
  } catch {
    return rawData;
  }
}

function stripLeadingSpace(value: string): string {
  return value.startsWith(" ") ? value.slice(1) : value;
}

function utf8ByteLength(str: string, encoder: TextEncoder): number {
  return encoder.encode(str).byteLength;
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  options?: SseParseOptions,
): AsyncGenerator<SseEvent, void, undefined> {
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const signal = options?.signal;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let streamDone = false;

  const assertWithinLineLimit = (text: string): void => {
    // UTF-8 uses at most 3 bytes per UTF-16 code unit; avoid allocating unless close to the cap.
    if (text.length * 3 > maxLineBytes && utf8ByteLength(text, encoder) > maxLineBytes) {
      throw new ProtocolError(`SSE line exceeded maximum length of ${maxLineBytes} bytes`);
    }
  };

  const flushEvent = (): SseEvent | null => {
    if (eventName.length === 0 && dataLines.length === 0) {
      return null;
    }
    const rawData = dataLines.join("\n");
    const evt: SseEvent = {
      event: eventName.length > 0 ? eventName : "message",
      data: decodeEventPayload(rawData),
      raw: rawData,
    };
    eventName = "";
    dataLines = [];
    return evt;
  };

  const processLine = (rawLine: string): SseEvent | null => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    assertWithinLineLimit(line);

    if (line.startsWith(":")) {
      return {
        event: "heartbeat",
        data: line.slice(1).trim(),
        raw: line,
      };
    }
    if (line.length === 0) {
      return flushEvent();
    }
    if (line.startsWith("event:")) {
      eventName = stripLeadingSpace(line.slice("event:".length));
      return null;
    }
    if (line.startsWith("data:")) {
      dataLines.push(stripLeadingSpace(line.slice("data:".length)));
      return null;
    }
    return null;
  };

  const onAbort = (): void => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      if (signal?.aborted) {
        throw new TransportError("SSE stream aborted", { phase: "read", cause: signal.reason });
      }

      let chunkResult: ReadableStreamReadResult<Uint8Array>;
      try {
        chunkResult = await reader.read();
      } catch (cause) {
        if (signal?.aborted) {
          throw new TransportError("SSE stream aborted", { phase: "read", cause: signal.reason });
        }
        throw new TransportError("Failed reading SSE stream", { phase: "read", cause });
      }

      if (signal?.aborted) {
        throw new TransportError("SSE stream aborted", { phase: "read", cause: signal.reason });
      }

      if (chunkResult.done) {
        streamDone = true;
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(chunkResult.value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const lineRaw = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const evt = processLine(lineRaw);
        if (evt !== null) {
          yield evt;
        }
        newlineIdx = buffer.indexOf("\n");
      }

      assertWithinLineLimit(buffer);
    }

    if (buffer.length > 0) {
      const evt = processLine(buffer);
      if (evt !== null) {
        yield evt;
      }
    }
    const trailing = flushEvent();
    if (trailing !== null) {
      yield trailing;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
