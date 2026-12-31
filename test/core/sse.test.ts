import { describe, expect, it } from "vitest";
import { ProtocolError, TransportError, parseSseStream, type SseEvent } from "../../src/index.js";

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("parseSseStream", () => {
  it("parses heartbeats, JSON events, multiline data, CRLF endings, and plain text payloads", async () => {
    const stream = streamFromChunks([
      ": ping\r\n",
      "event: status\r\n",
      'data: {"state":"running"}\r\n\r\n',
      "data: line 1\n",
      "data: line 2\n\n",
      "event: done\ndata: bye",
    ]);

    const events = [];
    for await (const evt of parseSseStream(stream)) {
      events.push(evt);
    }

    expect(events).toEqual([
      { event: "heartbeat", data: "ping", raw: ": ping" },
      { event: "status", data: { state: "running" }, raw: '{"state":"running"}' },
      { event: "message", data: "line 1\nline 2", raw: "line 1\nline 2" },
      { event: "done", data: "bye", raw: "bye" },
    ]);
  });

  it("throws ProtocolError when a line exceeds maxLineBytes", async () => {
    const stream = streamFromChunks(["data: " + "x".repeat(200) + "\n\n"]);
    const consume = async () => {
      for await (const _evt of parseSseStream(stream, { maxLineBytes: 64 })) {
        // consume
      }
    };
    await expect(consume()).rejects.toThrow(ProtocolError);
  });

  it("aborts cleanly when AbortSignal fires", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(": keepalive\n"));
      },
    });

    const received: SseEvent[] = [];
    await expect(
      (async () => {
        for await (const evt of parseSseStream(stream, { signal: controller.signal })) {
          received.push(evt);
          controller.abort(new Error("stop"));
        }
      })(),
    ).rejects.toThrow(TransportError);
    expect(received).toHaveLength(1);
  });

  it("cancels underlying ReadableStream when consumer breaks out early", async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("event: status\ndata: first\n\ndata: second\n\n"));
      },
      cancel() {
        canceled = true;
      },
    });

    const received: SseEvent[] = [];
    for await (const evt of parseSseStream(stream)) {
      received.push(evt);
      break;
    }

    expect(received).toHaveLength(1);
    expect(canceled).toBe(true);
  });

  it("strips at most one leading space after data: per WHATWG SSE spec", async () => {
    const stream = streamFromChunks([
      "data:   indented  \n",
      "data:no-space \n\n",
    ]);

    const events: SseEvent[] = [];
    for await (const evt of parseSseStream(stream)) {
      events.push(evt);
    }

    expect(events).toEqual([
      {
        event: "message",
        data: "  indented  \nno-space ",
        raw: "  indented  \nno-space ",
      },
    ]);
  });

  it("swallows reader.cancel() rejections on AbortSignal without emitting unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const controller = new AbortController();
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(": keepalive\n"));
        },
        cancel() {
          return Promise.reject(new DOMException("This operation was aborted", "AbortError"));
        },
      });

      const received: SseEvent[] = [];
      await expect(
        (async () => {
          for await (const evt of parseSseStream(stream, { signal: controller.signal })) {
            received.push(evt);
            setTimeout(() => controller.abort(), 10);
          }
        })(),
      ).rejects.toThrow(TransportError);

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(received).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
