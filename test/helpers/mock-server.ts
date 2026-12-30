import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly query: URLSearchParams;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
  readonly bodyText: string;
  readonly json: unknown;
}

export type RouteHandler = (
  req: RecordedRequest,
  res: http.ServerResponse,
) => void | Promise<void>;

export interface MockServer {
  readonly url: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export async function startMockServer(handler: RouteHandler): Promise<MockServer> {
  const requests: RecordedRequest[] = [];

  const server = http.createServer((nodeReq, nodeRes) => {
    const chunks: Buffer[] = [];
    nodeReq.on("data", (chunk: Buffer) => chunks.push(chunk));
    nodeReq.on("end", () => {
      const body = Buffer.concat(chunks);
      const bodyText = body.toString("utf8");
      let json: unknown = undefined;
      if (bodyText.length > 0) {
        try {
          json = JSON.parse(bodyText) as unknown;
        } catch {
          json = undefined;
        }
      }
      const rawUrl = nodeReq.url ?? "/";
      const parsed = new URL(rawUrl, "http://127.0.0.1");
      const recorded: RecordedRequest = {
        method: nodeReq.method ?? "GET",
        path: parsed.pathname,
        url: rawUrl,
        query: parsed.searchParams,
        headers: nodeReq.headers,
        body,
        bodyText,
        json,
      };
      requests.push(recorded);

      Promise.resolve(handler(recorded, nodeRes)).catch((err: unknown) => {
        if (!nodeRes.headersSent) {
          nodeRes.statusCode = 500;
          nodeRes.setHeader("content-type", "application/json");
          nodeRes.end(JSON.stringify({ error: "mock_handler_error", message: String(err) }));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      res.setHeader(k, v);
    }
  }
  res.end(JSON.stringify(body));
}
