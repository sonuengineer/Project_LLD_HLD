/**
 * Stage 3: the admin page -- one static HTML page (src/admin-page.ts) plus a small JSON API, over node:http,
 * bound to 127.0.0.1 ONLY (there is no option to change that).
 *
 * Loopback-only is not enough on its own: any website open in the same browser can make the browser send
 * requests to http://127.0.0.1:<port>. Two cheap checks close that:
 *   - Host header must be 127.0.0.1:<port>, localhost:<port> or [::1]:<port>. A DNS-rebinding page (evil.com
 *     re-pointed at 127.0.0.1) sends "Host: evil.com" and gets 403.
 *   - A state-changing request must be POST with Content-Type: application/json. A cross-site page cannot send
 *     that without a CORS preflight, which this server never approves (no Access-Control-* headers, ever); a
 *     plain HTML form can only send form/text types, which get 415. If an Origin header is present it must be
 *     this page's own origin, or 403.
 * Every API input is validated; an invalid request changes nothing and gets a 4xx with {"error": "..."}.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ADMIN_PAGE_HTML } from "./admin-page.js";
import { DomainError } from "./domain.js";
import type { ListName } from "./store.js";

export interface AdminBackend {
  status(): unknown;
  recent(limit: number): unknown;
  topBlocked(limit: number): unknown;
  lists(): unknown;
  editList(list: ListName, action: "add" | "remove", domain: string): Promise<boolean>;
  refresh(): Promise<unknown>;
  pause(minutes: number): number;
  resume(): void;
}

export class HttpError extends Error {
  override name = "HttpError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY = 10 * 1024;
export const MAX_PAUSE_MINUTES = 24 * 60;

function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8"): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, `request body over ${MAX_BODY} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function intParam(url: URL, name: string, def: number, min: number, max: number): number {
  const v = url.searchParams.get(name);
  if (v === null) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `"${name}" must be an integer from ${min} to ${max}`);
  return n;
}

export class AdminServer {
  private server?: http.Server;
  private port = 0;

  constructor(private readonly backend: AdminBackend) {}

  async listen(port: number): Promise<{ host: string; port: number }> {
    const server = http.createServer((req, res) => {
      this.route(req, res).catch((e: unknown) => {
        if (e instanceof HttpError) send(res, e.status, { error: e.message });
        else if (e instanceof DomainError) send(res, 400, { error: e.message });
        else send(res, 500, { error: "internal error" });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return { host: "127.0.0.1", port: this.port };
  }

  async close(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections();
    });
  }

  private checkHost(req: http.IncomingMessage): void {
    const allowed = [`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`];
    if (!allowed.includes((req.headers.host ?? "").toLowerCase())) throw new HttpError(403, "unexpected Host header");
  }

  private checkWrite(req: http.IncomingMessage): void {
    const ct = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (ct !== "application/json") throw new HttpError(415, "POST bodies must be Content-Type: application/json");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${this.port}` && origin !== `http://localhost:${this.port}` && origin !== `http://[::1]:${this.port}`) {
      throw new HttpError(403, "cross-origin request refused");
    }
  }

  private async jsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const text = await readBody(req);
    let v: unknown;
    try {
      v = text === "" ? {} : JSON.parse(text);
    } catch {
      throw new HttpError(400, "body is not valid JSON");
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HttpError(400, "body must be a JSON object");
    return v as Record<string, unknown>;
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.checkHost(req);
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const method = req.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    const b = this.backend;
    const isPost = method === "POST";
    if (isPost) this.checkWrite(req);

    switch (key) {
      case "GET /":
        return send(res, 200, ADMIN_PAGE_HTML, "text/html; charset=utf-8");
      case "GET /api/status":
        return send(res, 200, b.status());
      case "GET /api/queries":
        return send(res, 200, { queries: b.recent(intParam(url, "limit", 100, 1, 1000)) });
      case "GET /api/top-blocked":
        return send(res, 200, { top: b.topBlocked(intParam(url, "limit", 20, 1, 200)) });
      case "GET /api/lists":
        return send(res, 200, b.lists());
      case "POST /api/lists": {
        const body = await this.jsonBody(req);
        const { list, action, domain } = body;
        if (list !== "allow" && list !== "block") throw new HttpError(400, `"list" must be "allow" or "block"`);
        if (action !== "add" && action !== "remove") throw new HttpError(400, `"action" must be "add" or "remove"`);
        if (typeof domain !== "string") throw new HttpError(400, `"domain" must be a string`);
        const changed = await b.editList(list, action, domain);
        return send(res, 200, { changed, lists: b.lists() });
      }
      case "POST /api/refresh":
        await this.jsonBody(req);
        return send(res, 200, { sources: await b.refresh() });
      case "POST /api/pause": {
        const { minutes } = await this.jsonBody(req);
        if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_PAUSE_MINUTES) {
          throw new HttpError(400, `"minutes" must be an integer from 1 to ${MAX_PAUSE_MINUTES}`);
        }
        return send(res, 200, { pausedUntil: b.pause(minutes) });
      }
      case "POST /api/resume":
        await this.jsonBody(req);
        b.resume();
        return send(res, 200, { pausedUntil: null });
    }
    const knownPath = ["/", "/api/status", "/api/queries", "/api/top-blocked", "/api/lists", "/api/refresh", "/api/pause", "/api/resume"].includes(url.pathname);
    throw new HttpError(knownPath ? 405 : 404, knownPath ? `${method} not allowed here` : "not found");
  }
}
