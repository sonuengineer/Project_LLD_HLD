/**
 * Shared helpers for the Stage 3 tests. Nothing here touches the internet: "blocklist URLs" are served by a
 * local node:http server on 127.0.0.1 port 0, and the DNS upstream is the existing StubUpstream.
 */
import dgram from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { buildQuery, decodeResponse, type DecodedResponse } from "../src/wire.js";

export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sinkhole-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export type Route = { status?: number; body?: string; hang?: boolean; headers?: Record<string, string> };

/** A local HTTP server whose routes can be changed between requests. */
export class ListServer {
  routes = new Map<string, Route>();
  hits = 0;
  private server?: http.Server;
  port = 0;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      this.hits++;
      const r = this.routes.get(req.url ?? "/");
      if (!r) {
        res.writeHead(404).end("nope");
        return;
      }
      if (r.hang) return; // never answer: the client's timeout must fire
      res.writeHead(r.status ?? 200, { "Content-Type": "text/plain", ...(r.headers ?? {}) }).end(r.body ?? "");
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
  }

  url(p: string): string {
    return `http://127.0.0.1:${this.port}${p}`;
  }

  async stop(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections();
    });
  }
}

export interface HttpResult {
  status: number;
  body: string;
  json: any;
}

/** node:http (not fetch) so tests can send any Host/Origin/Content-Type header, including hostile ones. */
export function request(port: number, method: string, p: string, opts: { body?: string | object; headers?: Record<string, string> } = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(body !== undefined && typeof opts.body === "object" ? { "Content-Type": "application/json" } : {}), ...(opts.headers ?? {}) };
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, body: text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function udpAsk(port: number, name: string, type: number, id = 0x1234, host = "127.0.0.1"): Promise<DecodedResponse> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(host.includes(":") ? "udp6" : "udp4");
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error(`no reply for ${name}`));
    }, 2000);
    sock.on("message", (buf) => {
      clearTimeout(timer);
      sock.close();
      resolve(decodeResponse(buf));
    });
    sock.send(buildQuery(id, name, type), port, host);
  });
}
