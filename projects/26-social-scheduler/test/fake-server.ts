// A local stand-in for Mastodon / a Bluesky PDS: node:http on 127.0.0.1, port 0. Tests script each response;
// nothing in this suite ever talks to a real social network.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown; // parsed JSON, or the raw string if it was not JSON, or undefined if empty
}

export interface FakeReply {
  status?: number; // default 200
  json?: unknown;
  text?: string; // raw body instead of json
  delayMs?: number; // wait this long before answering (timeout tests)
  destroy?: boolean; // drop the connection without answering (network-error tests)
}

export type FakeHandler = (req: RecordedRequest, index: number) => FakeReply;

export interface FakeServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export async function startFakeServer(handler: FakeHandler): Promise<FakeServer> {
  const requests: RecordedRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw === "" ? undefined : raw;
      try {
        if (raw !== "") body = JSON.parse(raw);
      } catch {
        // keep raw string
      }
      const recorded: RecordedRequest = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body };
      requests.push(recorded);
      const reply = handler(recorded, requests.length - 1);
      const answer = (): void => {
        if (reply.destroy) {
          req.socket.destroy();
          return;
        }
        const text = reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json));
        res.writeHead(reply.status ?? 200, { "Content-Type": reply.text !== undefined ? "text/plain" : "application/json" });
        res.end(text);
      };
      if (reply.delayMs) {
        const t = setTimeout(() => {
          timers.delete(t);
          answer();
        }, reply.delayMs);
        timers.add(t);
      } else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const t of timers) clearTimeout(t);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// A URL on which nothing is listening (ECONNREFUSED): bind port 0, note it, close it.
export async function deadUrl(): Promise<string> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
