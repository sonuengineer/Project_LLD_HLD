// The HTTP API and the web app. For a browser on the owner's phone or laptop: a cookie session, not an API key.
//
//   GET    /healthz                                    200 "ok" (no auth, reveals nothing; for the container)
//   GET    /, /app.js, /style.css                      the web app (static, no auth, holds no secrets)
//   POST   /api/login            { password }          204 + Set-Cookie | 401 LOGIN_FAILED | 429 LOGIN_LOCKED
//   POST   /api/logout                                 204, cookie cleared
//   --- everything below needs the session cookie (401 UNAUTHORIZED otherwise) ---
//   GET    /api/session                                200 { ok: true } (the app asks "am I logged in?")
//   POST   /api/recordings       { mimeType, title? }  201 RecordingView
//   GET    /api/recordings                             200 RecordingView[] (newest first)
//   GET    /api/recordings/:id                         200 RecordingView
//   PATCH  /api/recordings/:id   { title }             200 RecordingView
//   DELETE /api/recordings/:id                         204 (after every file is gone)
//   PUT    /api/recordings/:id/chunks/:n  raw bytes    201 stored | 200 { duplicate: true }
//   GET    /api/recordings/:id/upload-status           200 { id, state, received: number[], bytes }
//   POST   /api/recordings/:id/finish { totalChunks, truncate? }   202 RecordingView (PROCESSING or later)
//   POST   /api/recordings/:id/retry                   202 RecordingView (FAILED -> PROCESSING)
//   GET    /api/storage                                200 { usedBytes, freeBytes, totalBytes, recordings, minFreeBytes }
//   GET    /media/:id/master.m3u8 | thumb.jpg                       a READY stage-2 recording (Range ok)
//   GET    /media/:id/<NNNp>/index.m3u8 | <NNNp>/seg_NNNNN.ts       its renditions
//   GET    /media/:id/index.m3u8 | seg_NNNNN.ts                     a READY stage-1 (single-rendition) recording
//   GET    /media/:id/display.jpg | thumb.jpg                       a READY photo
//   GET    /download/:id                                            a READY photo's original (attachment)
//
// CSRF: the cookie is SameSite=Strict, AND every request that is not GET/HEAD must carry the header
// "X-Requested-With: vault" (403 CSRF_REJECTED otherwise). A cross-site form cannot set a custom header, and a
// cross-site fetch() that sets one needs a CORS preflight this server never approves. Login and logout included
// (login CSRF would log the owner's browser into... the owner's account, harmless here, but the rule has no
// exceptions that way).
//
// Errors: { "error": { "code", "message", "chunks"?, "retryAfterSec"? } }. Every VaultErrorCode is mapped in
// STATUS_BY_CODE and none of them to 500; 500 only for something truly unexpected (logged, never leaked).
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import type { OwnerAuth } from "../auth.js";
import { VaultError, type VaultErrorCode } from "../errors.js";
import { RENDITION_RE } from "../hls.js";
import { downloadName } from "../media-types.js";
import { SEGMENT_RE } from "../transcoder.js";
import type { Recording } from "../types.js";
import type { Vault } from "../vault.js";

export interface AppOptions {
  vault: Vault;
  auth: OwnerAuth;
  /** Add `Secure` to the session cookie. Default true; only a plain-http local test turns it off. */
  cookieSecure?: boolean;
  /** Express "trust proxy" (behind Caddy on the same host: "loopback", or 1 for one hop). Default false. */
  trustProxy?: boolean | number | string;
  publicDir?: string;
  log?: (message: string, error: unknown) => void;
}

export const SESSION_COOKIE = "vault_session";
export const CSRF_HEADER = "x-requested-with";
export const CSRF_VALUE = "vault";

export const STATUS_BY_CODE: Record<VaultErrorCode, number> = {
  INVALID_REQUEST: 400,
  INVALID_MIME_TYPE: 400,
  UNKNOWN_RECORDING: 404,
  NOT_RECORDING: 409,
  EMPTY_CHUNK: 400,
  CHUNK_CONFLICT: 409,
  TOO_MANY_CHUNKS: 413,
  RECORDING_TOO_LARGE: 413,
  INSUFFICIENT_STORAGE: 507,
  MISSING_CHUNKS: 409,
  CHUNKS_BEYOND_TOTAL: 409,
  ALREADY_FINISHED: 409,
  NOT_FAILED: 409,
  UNAUTHORIZED: 401,
  LOGIN_FAILED: 401,
  LOGIN_LOCKED: 429,
  CSRF_REJECTED: 403,
};

const M3U8 = "application/vnd.apple.mpegurl";

/** The only names /media serves at the top of a recording, with their exact Content-Type. */
export function mediaType(file: string): string | null {
  if (file === "index.m3u8" || file === "master.m3u8") return M3U8;
  if (file === "thumb.jpg" || file === "display.jpg") return "image/jpeg";
  if (SEGMENT_RE.test(file)) return "video/mp2t";
  return null;
}

/**
 * The allow-list of /media paths below the id: `file` alone (see mediaType), or `rendition`/`file` where the
 * rendition is NNNp and the file a media playlist or segment. Returns the relative path and the type, or null.
 * Express has already percent-decoded both params, so "%2F" or "%2e%2e" arrive as "/" and ".." and fail here.
 */
export function mediaFile(rendition: string | null, file: string): { rel: string; type: string } | null {
  if (rendition === null) {
    const type = mediaType(file);
    return type === null ? null : { rel: file, type };
  }
  if (!RENDITION_RE.test(rendition)) return null;
  if (file === "index.m3u8") return { rel: `${rendition}/${file}`, type: M3U8 };
  if (SEGMENT_RE.test(file)) return { rel: `${rendition}/${file}`, type: "video/mp2t" };
  return null;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RecordingView {
  id: string;
  title: string;
  mimeType: string;
  state: Recording["state"];
  createdAt: number;
  updatedAt: number;
  chunksReceived: number;
  totalChunks: number | null;
  bytes: number;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  error: string | null;
  attempts: number;
  /** master.m3u8 for stage-2 recordings, index.m3u8 for stage-1 ones; null unless READY. */
  playlistUrl: string | null;
  thumbUrl: string | null;
  kind: Recording["kind"];
  origin: Recording["origin"];
  /** Photos only, READY only: the display copy and the original (download, attachment). */
  displayUrl: string | null;
  downloadUrl: string | null;
  hlsLayout: Recording["hlsLayout"];
  renditions: Array<{ name: string; width: number; height: number; bandwidth: number }>;
  /** Percent of the running transcode (PROCESSING and running only), else null. */
  progress: number | null;
  storedBytes: number | null;
}

export function toView(r: Recording, progress: number | null = null): RecordingView {
  const ready = r.state === "READY";
  return {
    id: r.id,
    title: r.title,
    mimeType: r.mimeType,
    state: r.state,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    chunksReceived: r.chunksReceived.length,
    totalChunks: r.totalChunks,
    bytes: r.bytes,
    durationSec: r.durationSec,
    width: r.width,
    height: r.height,
    error: r.error,
    attempts: r.attempts,
    playlistUrl: ready && r.kind === "video" ? `/media/${r.id}/${r.hlsLayout === "abr" ? "master.m3u8" : "index.m3u8"}` : null,
    thumbUrl: ready ? `/media/${r.id}/thumb.jpg` : null,
    kind: r.kind,
    origin: r.origin,
    displayUrl: ready && r.kind === "photo" ? `/media/${r.id}/display.jpg` : null,
    downloadUrl: ready && r.kind === "photo" ? `/download/${r.id}` : null,
    hlsLayout: r.hlsLayout,
    renditions: r.renditions.map((x) => ({ name: x.name, width: x.width, height: x.height, bandwidth: x.bandwidth })),
    progress: r.state === "PROCESSING" ? progress : null,
    storedBytes: r.storedBytes,
  };
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createApp(options: AppOptions): express.Express {
  const { vault, auth } = options;
  const cookieSecure = options.cookieSecure ?? true;
  const publicDir = options.publicDir ?? fileURLToPath(new URL("../../public", import.meta.url));
  const log = options.log ?? ((message, error) => console.error(message, error));

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", options.trustProxy ?? false);

  app.use((_req, res, next) => {
    res.set({
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Permissions-Policy": "camera=(self), microphone=(self), geolocation=()",
    });
    next();
  });

  app.get("/healthz", (_req, res) => {
    res.type("text/plain").set("Cache-Control", "no-store").send("ok");
  });

  // redirect: false -- no "add a trailing slash" 301 for directories (an encoded "../.." that normalises back to
  // the public root would otherwise get one); such a path simply falls through to the routes below.
  app.use(express.static(publicDir, { index: "index.html", dotfiles: "ignore", maxAge: 0, redirect: false }));

  // CSRF, before any body is parsed or any state is read.
  app.use((req, _res, next) => {
    if (!SAFE_METHODS.has(req.method) && req.get(CSRF_HEADER) !== CSRF_VALUE) {
      throw new VaultError("CSRF_REJECTED", `state-changing requests need the header X-Requested-With: ${CSRF_VALUE}`);
    }
    next();
  });

  app.use("/api", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const json = express.json({ limit: "16kb" });
  const requireJson = (req: Request) => {
    if (!req.is("application/json")) throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  };
  const bodyField = (req: Request, field: string): unknown => (isPlainObject(req.body) ? req.body[field] : undefined);
  const tokenOf = (req: Request) => readCookie(req.get("cookie"), SESSION_COOKIE);

  const cookie = (value: string, maxAgeSec: number) =>
    [`${SESSION_COOKIE}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSec}`, ...(cookieSecure ? ["Secure"] : [])].join("; ");

  app.post(
    "/api/login",
    json,
    asyncRoute(async (req, res) => {
      requireJson(req);
      const token = await auth.login(bodyField(req, "password"));
      res.set("Set-Cookie", cookie(token, Math.floor(auth.sessionTtlMs / 1000))).status(204).end();
    }),
  );

  app.post("/api/logout", (req, res) => {
    auth.logout(tokenOf(req));
    res.set("Set-Cookie", cookie("", 0)).status(204).end();
  });

  // Everything else under /api and /media needs a session.
  const requireSession = (req: Request, _res: Response, next: NextFunction) => {
    if (!auth.isValid(tokenOf(req))) throw new VaultError("UNAUTHORIZED", "log in first");
    next();
  };
  app.use("/api", requireSession);
  app.use("/media", requireSession);
  app.use("/download", requireSession);

  app.get("/api/session", (_req, res) => {
    res.json({ ok: true });
  });

  app.post(
    "/api/recordings",
    json,
    asyncRoute(async (req, res) => {
      requireJson(req);
      const rec = await vault.create({
        title: bodyField(req, "title"),
        mimeType: bodyField(req, "mimeType"),
        fileName: bodyField(req, "fileName"),
        origin: bodyField(req, "origin"),
      });
      res.status(201).location(`/api/recordings/${rec.id}`).json(toView(rec));
    }),
  );

  const view = (r: Recording) => toView(r, vault.progressOf(r.id));

  app.get("/api/recordings", (_req, res) => {
    res.json(vault.list().map(view));
  });

  app.get("/api/recordings/:id", (req, res) => {
    res.json(view(vault.get(req.params.id!)));
  });

  app.get(
    "/api/storage",
    asyncRoute(async (_req, res) => {
      res.json(await vault.storage());
    }),
  );

  app.patch(
    "/api/recordings/:id",
    json,
    asyncRoute(async (req, res) => {
      requireJson(req);
      res.json(toView(await vault.rename(req.params.id!, bodyField(req, "title"))));
    }),
  );

  app.delete(
    "/api/recordings/:id",
    asyncRoute(async (req, res) => {
      await vault.delete(req.params.id!);
      res.status(204).end();
    }),
  );

  app.put(
    "/api/recordings/:id/chunks/:n",
    // Any Content-Type (the browser sends the Blob's own, e.g. video/webm;codecs=...). Over the limit -> 413
    // before anything is stored.
    express.raw({ type: () => true, limit: vault.maxChunkBytes }),
    asyncRoute(async (req, res) => {
      const n = /^\d{1,7}$/.test(req.params.n!) ? Number(req.params.n) : Number.NaN;
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const result = await vault.putChunk(req.params.id!, n, data);
      res.status(result.duplicate ? 200 : 201).json(result);
    }),
  );

  app.get("/api/recordings/:id/upload-status", (req, res) => {
    res.json(vault.uploadStatus(req.params.id!));
  });

  app.post(
    "/api/recordings/:id/finish",
    json,
    asyncRoute(async (req, res) => {
      requireJson(req);
      const rec = await vault.finish(req.params.id!, bodyField(req, "totalChunks"), { truncate: bodyField(req, "truncate") === true });
      res.status(202).json(toView(rec));
    }),
  );

  app.post(
    "/api/recordings/:id/retry",
    asyncRoute(async (req, res) => {
      res.status(202).json(toView(await vault.retry(req.params.id!)));
    }),
  );

  const media = (req: Request, res: Response, next: NextFunction) => {
    const allowed = mediaFile(req.params.rendition ?? null, req.params.file!);
    const path = allowed === null ? null : vault.mediaPath(req.params.id!, allowed.rel);
    if (allowed === null || path === null) throw new HttpError(404, "NOT_FOUND", "no such media file");
    const type = allowed.type;
    // Never changes once READY (ids are never reused). Private: only the owner's browser may keep it.
    res.set("Cache-Control", "private, max-age=86400").type(type);
    res.sendFile(path, { cacheControl: false, dotfiles: "deny" }, (error?: Error & { status?: number; statusCode?: number }) => {
      if (error === undefined || res.headersSent) return;
      const status = error.status ?? error.statusCode;
      if (status === 404) next(new HttpError(404, "NOT_FOUND", "no such media file"));
      else if (status === 416) next(new HttpError(416, "RANGE_NOT_SATISFIABLE", "range not satisfiable"));
      else next(error);
    });
  };
  app.get("/media/:id/:file", media);
  // The original of a photo, as uploaded (EXIF and GPS included: it is the owner's own file), as an attachment so
  // the browser saves it instead of rendering it (an SVG or HTML disguised as an image could never run here).
  app.get("/download/:id", (req, res, next) => {
    const found = vault.originalPath(req.params.id!);
    if (found === null) throw new HttpError(404, "NOT_FOUND", "no such original");
    const name = downloadName(found.rec.title, found.rec.mimeType, found.rec.id);
    res.set({ "Cache-Control": "private, max-age=86400", "Content-Disposition": `attachment; filename="${name}"` });
    res.type("application/octet-stream");
    res.sendFile(found.path, { cacheControl: false, dotfiles: "deny" }, (error?: Error & { status?: number; statusCode?: number }) => {
      if (error === undefined || res.headersSent) return;
      next((error.status ?? error.statusCode) === 404 ? new HttpError(404, "NOT_FOUND", "no such original") : error);
    });
  });
  app.get("/media/:id/:rendition/:file", media);

  app.use(() => {
    throw new HttpError(404, "NOT_FOUND", "no such route");
  });

  // Four arguments: this is how Express recognises an error handler.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    const { status, body } = toHttp(error, log);
    if (body.retryAfterSec !== undefined) res.set("Retry-After", String(body.retryAfterSec));
    res.removeHeader("Cache-Control");
    res.set("Cache-Control", "no-store");
    res.type("application/json").status(status).send(JSON.stringify({ error: body }));
  });

  return app;
}

type ErrorBody = { code: string; message: string; chunks?: readonly number[]; retryAfterSec?: number };

function toHttp(error: unknown, log: NonNullable<AppOptions["log"]>): { status: number; body: ErrorBody } {
  if (error instanceof HttpError) return { status: error.status, body: { code: error.code, message: error.message } };
  if (error instanceof VaultError) {
    const status = STATUS_BY_CODE[error.code] ?? 500;
    if (status === 500) {
      log("vault API: unmapped error code", error);
      return { status, body: { code: "INTERNAL", message: "internal error" } };
    }
    return { status, body: { code: error.code, message: error.message, ...error.details } };
  }
  // body-parser's own errors carry a `type`.
  const type = (error as { type?: unknown } | null)?.type;
  if (type === "entity.parse.failed") return { status: 400, body: { code: "INVALID_JSON", message: "body is not valid JSON" } };
  if (type === "entity.too.large") return { status: 413, body: { code: "BODY_TOO_LARGE", message: "body is over the size limit" } };
  if (type === "encoding.unsupported" || type === "charset.unsupported") {
    return { status: 415, body: { code: "UNSUPPORTED_ENCODING", message: "unsupported body encoding" } };
  }
  if (type === "request.aborted") return { status: 400, body: { code: "REQUEST_ABORTED", message: "request aborted" } };
  log("vault API: unexpected error", error);
  return { status: 500, body: { code: "INTERNAL", message: "internal error" } };
}
