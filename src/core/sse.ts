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

  const onAbort = (): void => {
    void reader.cancel(signal?.reason);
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

      if (chunkResult.done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(chunkResult.value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const lineRaw = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = lineRaw.endsWith("\r") ? lineRaw.slice(0, -1) : lineRaw;

        if (encoder.encode(line).byteLength > maxLineBytes) {
          throw new ProtocolError(`SSE line exceeded maximum length of ${maxLineBytes} bytes`);
        }

        if (line.startsWith(":")) {
          yield {
            event: "heartbeat",
            data: line.slice(1).trim(),
            raw: line,
          };
        } else if (line.length === 0) {
          const evt = flushEvent();
          if (evt !== null) {
            yield evt;
          }
        } else if (line.startsWith("event:")) {
          eventName = line.slice("event:".length).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).trim());
        }

        newlineIdx = buffer.indexOf("\n");
      }

      if (encoder.encode(buffer).byteLength > maxLineBytes) {
        throw new ProtocolError(`SSE line exceeded maximum length of ${maxLineBytes} bytes`);
      }
    }

    // Handle trailing buffered line without final newline
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (line.startsWith(":")) {
        yield { event: "heartbeat", data: line.slice(1).trim(), raw: line };
      } else if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    const trailing = flushEvent();
    if (trailing !== null) {
      yield trailing;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
