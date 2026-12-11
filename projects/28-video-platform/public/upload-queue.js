// The upload queue of the web app, as a plain ES module with its dependencies injected (storage, fetch, sleep,
// clock, online check, hash), so the logic runs unchanged in the browser and in Node tests (test/upload-queue.test.ts
// uses an in-memory storage adapter; the browser uses IndexedDB via openIdbStorage()).
//
// Two kinds of upload, one queue (oldest first, one request at a time):
//
//   camera  a recording made in this browser. Every MediaRecorder chunk is written to storage BEFORE any upload is
//           tried, and deleted from storage only AFTER the server confirmed it (201 stored, or 200 duplicate). So
//           a closed tab, a crashed browser or a dead phone loses nothing that was recorded: on the next visit the
//           queue finds the upload in storage, asks the server what it already has (upload-status), deletes those
//           local copies (the confirmation got lost, the server has them), uploads the rest, and finishes. A
//           recording whose tab died mid-recording never got a "Stop": it is finished with the contiguous prefix
//           the server has (truncate), exactly like the stale sweep would.
//           If storage is full (QuotaExceededError), the chunk is kept in memory instead, addChunk() reports
//           { quota: true } and the app stops the recording: what is saved stays saved.
//   file    a gallery file (video or photo). The file is NOT copied into storage (a 1 GB video would double the
//           space it takes on the phone and run into the quota); only its metadata is stored: name, size,
//           lastModified, slice size, slice count and a SHA-256 of the first slice. Slices are read from the File
//           with File.slice() when they are sent. After a reload the File object is gone, so the upload waits until
//           the owner picks the same file again; reattachFile() checks name + size + lastModified + first-slice
//           hash before it continues from what upload-status says the server has.
//
// Server answers: 201/200 = stored; 401 = ask for the password (onUnauthorized) and go on; 404 = the recording is
// gone on the server -> drop it locally; 409 NOT_RECORDING / ALREADY_FINISHED = already finished -> drop it locally;
// 409 CHUNK_CONFLICT, 400, 413 = cannot be fixed by retrying -> stop THIS upload with an error (local data kept,
// the owner can discard it); anything else (network, timeout, 5xx, 507 disk full, 429) = retry the same request
// with exponential backoff (1 s doubling to 30 s, with jitter), cut short by wake() (online / visible events).

/**
 * @typedef {{
 *   id: string, mode: "camera" | "file", mimeType: string, title: string, createdAt: number,
 *   totalChunks: number | null,
 *   fileName?: string, size?: number, lastModified?: number, chunkSize?: number, firstChunkHash?: string
 * }} UploadMeta
 *
 * @typedef {{
 *   listUploads(): Promise<UploadMeta[]>,
 *   getUpload(id: string): Promise<UploadMeta | undefined>,
 *   putUpload(meta: UploadMeta): Promise<void>,
 *   deleteUpload(id: string): Promise<void>,
 *   putChunk(id: string, n: number, blob: Blob): Promise<void>,
 *   getChunk(id: string, n: number): Promise<Blob | undefined>,
 *   listChunks(id: string): Promise<number[]>,
 *   deleteChunk(id: string, n: number): Promise<void>,
 * }} UploadStorage
 *
 * @typedef {{ status: number, json(): Promise<any> }} FetchResponse
 * @typedef {(url: string, init: { method: string, headers: Record<string, string>, body?: any, credentials?: string, cache?: string }) => Promise<FetchResponse>} FetchFn
 *
 * @typedef {{
 *   id: string, mode: "camera" | "file", title: string, fileName: string | null, createdAt: number,
 *   waitingChunks: number, needsFile: boolean, error: string | null, percent: number | null,
 *   bytesPerSec: number | null, recording: boolean
 * }} UploadSummary
 */

export const FILE_CHUNK_BYTES = 4 * 1024 * 1024; // below the server's 8 MB chunk cap and Caddy's 10 MB body limit
const MAX_BACKOFF_MS = 30_000;

/** Number of slices of a file: ceil(size / chunkSize), at least 1 (an empty file is still one, empty, slice). */
export function sliceCount(size, chunkSize) {
  if (!(chunkSize > 0)) throw new RangeError("chunkSize must be positive");
  return Math.max(1, Math.ceil(size / chunkSize));
}

/** Byte range [start, end) of slice n. */
export function sliceRange(n, size, chunkSize) {
  const start = n * chunkSize;
  return [start, Math.min(size, start + chunkSize)];
}

/** True for the storage-full error of IndexedDB / the browser storage APIs. */
export function isQuotaError(e) {
  return !!e && (e.name === "QuotaExceededError" || e.code === 22 || e.name === "NS_ERROR_DOM_QUOTA_REACHED");
}

/** Smallest k such that 0..k-1 are all in `received` (sorted or not). */
export function contiguousPrefix(received) {
  const set = new Set(received);
  let k = 0;
  while (set.has(k)) k++;
  return k;
}

class Fatal extends Error {}

export class UploadQueue {
  /**
   * @param {{
   *   storage: UploadStorage, fetch: FetchFn, onChange?: () => void, onUnauthorized?: () => Promise<void>,
   *   sleep?: (ms: number) => Promise<void>, random?: () => number, now?: () => number,
   *   isOnline?: () => boolean, hash?: (blob: Blob) => Promise<string>, log?: (msg: string) => void,
   * }} deps
   */
  constructor(deps) {
    this.storage = deps.storage;
    this.fetch = deps.fetch;
    this.onChange = deps.onChange ?? (() => {});
    this.onUnauthorized = deps.onUnauthorized ?? (async () => {});
    this.sleepFn = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    this.isOnline = deps.isOnline ?? (() => true);
    this.hash = deps.hash ?? sha256Hex;
    this.log = deps.log ?? (() => {});
    /** @type {Map<string, Blob>} chunks that could not be persisted (quota): `${id}/${n}` */
    this.memory = new Map();
    /** @type {Map<string, Blob>} File objects of file uploads, attached in this page */
    this.files = new Map();
    /** @type {Map<string, string>} per-upload errors that retrying cannot fix */
    this.errors = new Map();
    /** @type {Set<string>} camera uploads whose recorder is running in this page */
    this.active = new Set();
    /** @type {Map<string, Set<number>>} what the server has, learned from upload-status (once per page) + acks */
    this.serverHas = new Map();
    /** @type {Map<string, { bytes: number, startedAt: number, startBytes: number }>} file upload speed */
    this.speed = new Map();
    /** Messages for the owner about uploads that went away ("finished elsewhere", ...). */
    this.notices = [];
    this.failures = 0;
    this.lastError = "";
    this.running = false;
    this.state = "idle"; // idle | uploading | backoff | offline
    /** @type {(() => void) | null} */
    this.wakeUp = null;
    /** @type {Array<() => void>} */
    this.idleWaiters = [];
  }

  // ---------------------------------------------------------------- camera

  /** A recording has started on the server (POST /api/recordings): remember it before the first chunk. */
  async startCamera(id, mimeType, title = "") {
    this.active.add(id);
    this.serverHas.set(id, new Set()); // brand new: the server has nothing yet, no need to ask
    await this.storage.putUpload({ id, mode: "camera", mimeType, title, createdAt: this.now(), totalChunks: null });
    this.onChange();
  }

  /**
   * Persists chunk n, then lets the pump upload it. Resolves { quota: true } when storage is full: the chunk is
   * then kept in memory (it is still uploaded while the page lives) and the caller should stop recording.
   */
  async addChunk(id, n, blob) {
    let quota = false;
    try {
      await this.storage.putChunk(id, n, blob);
    } catch (e) {
      if (!isQuotaError(e)) throw e;
      quota = true;
      this.memory.set(`${id}/${n}`, blob);
    }
    this.onChange();
    this.kick();
    return { quota };
  }

  /** Stop was pressed: the recording is chunks 0..totalChunks-1. Upload what is left, then finish. */
  async finishCamera(id, totalChunks) {
    this.active.delete(id);
    const meta = await this.storage.getUpload(id);
    if (meta !== undefined) await this.storage.putUpload({ ...meta, totalChunks });
    this.onChange();
    this.kick();
  }

  // ---------------------------------------------------------------- file

  /** A gallery file to upload as recording `id` (already created on the server). */
  async startFile(id, file, mimeType, title = "", chunkSize = FILE_CHUNK_BYTES) {
    const total = sliceCount(file.size, chunkSize);
    const firstChunkHash = await this.hash(file.slice(...sliceRange(0, file.size, chunkSize)));
    this.files.set(id, file);
    this.serverHas.set(id, new Set());
    await this.storage.putUpload({
      id,
      mode: "file",
      mimeType,
      title,
      createdAt: this.now(),
      totalChunks: total,
      fileName: /** @type {any} */ (file).name ?? "",
      size: file.size,
      lastModified: /** @type {any} */ (file).lastModified ?? 0,
      chunkSize,
      firstChunkHash,
    });
    this.onChange();
    this.kick();
  }

  /**
   * After a reload: the owner picked a file to continue upload `id`. Resolves true and resumes if it is the same
   * file (name, size, lastModified and the first slice's hash), false otherwise.
   */
  async reattachFile(id, file) {
    const meta = await this.storage.getUpload(id);
    if (meta === undefined || meta.mode !== "file") return false;
    const f = /** @type {any} */ (file);
    if (f.name !== meta.fileName || file.size !== meta.size || f.lastModified !== meta.lastModified) return false;
    const chunkSize = meta.chunkSize ?? FILE_CHUNK_BYTES;
    if ((await this.hash(file.slice(...sliceRange(0, file.size, chunkSize)))) !== meta.firstChunkHash) return false;
    this.files.set(id, file);
    this.errors.delete(id);
    this.onChange();
    this.kick();
    return true;
  }

  // ---------------------------------------------------------------- control

  /** Gives up on an upload: local data and the server's recording. */
  async discard(id) {
    this.active.delete(id);
    this.files.delete(id);
    this.errors.delete(id);
    for (const k of [...this.memory.keys()]) if (k.startsWith(`${id}/`)) this.memory.delete(k);
    await this.storage.deleteUpload(id);
    try {
      await this.request("DELETE", `/api/recordings/${id}`);
    } catch {
      // the stale sweep removes it on the server eventually
    }
    this.onChange();
  }

  /** Cuts a backoff (or an offline wait) short. */
  wake() {
    if (this.wakeUp) this.wakeUp();
  }

  /** Starts the pump if it is not running. */
  kick() {
    if (this.running) {
      this.wake();
      return;
    }
    this.running = true;
    void this.run().finally(() => {
      this.running = false;
      this.state = "idle";
      this.onChange();
      for (const w of this.idleWaiters.splice(0)) w();
    });
  }

  /** Resolves when the pump has nothing (actionable) left and stopped. */
  idle() {
    if (!this.running) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /** What the UI shows: one line per upload still in storage. */
  async summary() {
    /** @type {UploadSummary[]} */
    const out = [];
    for (const m of await this.uploads()) {
      const local = await this.localChunks(m.id);
      let percent = null;
      let bytesPerSec = null;
      if (m.mode === "file" && m.totalChunks) {
        const has = this.serverHas.get(m.id);
        if (has !== undefined) percent = Math.min(100, Math.floor((has.size / m.totalChunks) * 100));
        const s = this.speed.get(m.id);
        if (s !== undefined) {
          const sec = (this.now() - s.startedAt) / 1000;
          bytesPerSec = sec > 0 ? (s.bytes - s.startBytes) / sec : null;
        }
      }
      out.push({
        id: m.id,
        mode: m.mode,
        title: m.title,
        fileName: m.fileName ?? null,
        createdAt: m.createdAt,
        waitingChunks: local.length,
        needsFile: m.mode === "file" && !this.files.has(m.id),
        error: this.errors.get(m.id) ?? null,
        percent,
        bytesPerSec,
        recording: this.active.has(m.id),
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- the pump

  async uploads() {
    return (await this.storage.listUploads()).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  async localChunks(id) {
    const set = new Set(await this.storage.listChunks(id));
    for (const k of this.memory.keys()) if (k.startsWith(`${id}/`)) set.add(Number(k.slice(id.length + 1)));
    return [...set].sort((a, b) => a - b);
  }

  async run() {
    for (;;) {
      if (!this.isOnline()) {
        this.state = "offline";
        this.onChange();
        await new Promise((r) => (this.wakeUp = () => r(undefined)));
        this.wakeUp = null;
        continue;
      }
      const next = await this.nextWork();
      if (next === null) return;
      this.state = "uploading";
      try {
        await next();
        this.failures = 0;
        this.lastError = "";
      } catch (e) {
        if (e instanceof Fatal) continue; // recorded in this.errors by whoever threw it
        // Retryable: network, timeout, 5xx, 507, 429.
        this.failures++;
        this.lastError = e instanceof Error ? e.message : String(e);
        this.state = "backoff";
        this.onChange();
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (this.failures - 1)) * (0.5 + this.random() * 0.5);
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (!done) {
              done = true;
              resolve(undefined);
            }
          };
          this.wakeUp = finish;
          void this.sleepFn(delay).then(finish);
        });
        this.wakeUp = null;
      }
      this.onChange();
    }
  }

  /** The next unit of work (one request, roughly), or null when nothing can be done right now. */
  async nextWork() {
    for (const m of await this.uploads()) {
      if (this.errors.has(m.id)) continue;
      // Asked even for a paused file upload: it gives the "paused at N%" figure and notices a deleted one.
      if (!this.serverHas.has(m.id)) return () => this.checkServer(m);
      if (m.mode === "file" && !this.files.has(m.id)) continue; // waits for the owner to pick the file again
      if (m.mode === "camera") {
        const local = await this.localChunks(m.id);
        if (local.length > 0) return () => this.sendCameraChunk(m, local[0]);
        if (this.active.has(m.id)) continue; // still recording here: more chunks will come
        if (m.totalChunks !== null) return () => this.finish(m, m.totalChunks ?? 0);
        // The tab that recorded it is gone and never pressed Stop: finish what the server has.
        return () => this.finish(m, contiguousPrefix([...(this.serverHas.get(m.id) ?? [])]), true);
      }
      const has = /** @type {Set<number>} */ (this.serverHas.get(m.id));
      const total = m.totalChunks ?? 0;
      for (let n = 0; n < total; n++) if (!has.has(n)) return () => this.sendFileSlice(m, n);
      return () => this.finish(m, total);
    }
    return null;
  }

  /** First touch of an upload in this page: ask the server what it has (resume after a reload). */
  async checkServer(m) {
    const r = await this.request("GET", `/api/recordings/${m.id}/upload-status`);
    if (r.status === 404) return this.drop(m, "it no longer exists on the server");
    if (r.status !== 200) throw new Error(`upload-status: HTTP ${r.status}`);
    const body = await r.json();
    if (body.state !== "RECORDING") return this.drop(m, "it was already finished");
    const received = new Set(/** @type {number[]} */ (body.received));
    this.serverHas.set(m.id, received);
    if (m.mode === "camera") {
      // Confirmed before the crash, but the local delete never happened: the server has these, drop our copies.
      for (const n of await this.localChunks(m.id)) if (received.has(n)) await this.forgetChunk(m.id, n);
    }
  }

  async sendCameraChunk(m, n) {
    const blob = this.memory.get(`${m.id}/${n}`) ?? (await this.storage.getChunk(m.id, n));
    if (blob === undefined) return; // another tab sent and deleted it meanwhile
    await this.putChunk(m, n, blob);
    await this.forgetChunk(m.id, n); // ONLY after the server confirmed it
  }

  async sendFileSlice(m, n) {
    const file = /** @type {Blob} */ (this.files.get(m.id));
    const chunkSize = m.chunkSize ?? FILE_CHUNK_BYTES;
    const [start, end] = sliceRange(n, file.size, chunkSize);
    if (!this.speed.has(m.id)) {
      const already = (this.serverHas.get(m.id)?.size ?? 0) * chunkSize;
      this.speed.set(m.id, { bytes: already, startedAt: this.now(), startBytes: already });
    }
    await this.putChunk(m, n, file.slice(start, end));
    const s = this.speed.get(m.id);
    if (s !== undefined) s.bytes += end - start;
  }

  async putChunk(m, n, blob) {
    const r = await this.request("PUT", `/api/recordings/${m.id}/chunks/${n}`, blob);
    if (r.status === 201 || r.status === 200) {
      this.serverHas.get(m.id)?.add(n);
      return;
    }
    const err = await errorOf(r);
    if (r.status === 404) return this.drop(m, "it no longer exists on the server", true);
    if (r.status === 409 && err.code === "NOT_RECORDING") return this.drop(m, "it was already finished", true);
    if ([400, 409, 413].includes(r.status)) this.fail(m, `${err.code ?? r.status}: ${err.message ?? "refused"}`);
    throw new Error(err.message ?? `HTTP ${r.status}`);
  }

  async finish(m, total, truncate = false) {
    if (total < 1) {
      // Nothing usable reached the server: remove the empty recording.
      await this.request("DELETE", `/api/recordings/${m.id}`).catch(() => {});
      return this.drop(m, "nothing was uploaded");
    }
    const r = await this.request("POST", `/api/recordings/${m.id}/finish`, truncate ? { totalChunks: total, truncate: true } : { totalChunks: total });
    if (r.status === 202) {
      await this.storage.deleteUpload(m.id);
      this.cleanup(m.id);
      return;
    }
    const err = await errorOf(r);
    if (r.status === 404) return this.drop(m, "it no longer exists on the server");
    if (r.status === 409 && err.code === "ALREADY_FINISHED") return this.drop(m, "it was already finished");
    if (r.status === 409 && err.code === "MISSING_CHUNKS") {
      this.serverHas.delete(m.id); // ask the server again what it has
      if (m.mode === "camera") {
        // A chunk that only lived in memory (storage full) is gone: finish with the contiguous prefix instead.
        await this.storage.putUpload({ ...m, totalChunks: null });
        this.active.delete(m.id);
      }
      // A file upload simply sends the missing slices again (it still has the file).
      return;
    }
    if ([400, 409, 413].includes(r.status)) this.fail(m, `${err.code ?? r.status}: ${err.message ?? "refused"}`);
    throw new Error(err.message ?? `HTTP ${r.status}`);
  }

  async forgetChunk(id, n) {
    this.memory.delete(`${id}/${n}`);
    await this.storage.deleteChunk(id, n);
  }

  /** The upload is over without our doing (deleted or finished on the server): forget it locally. */
  async drop(m, why, throwAfter = false) {
    await this.storage.deleteUpload(m.id);
    this.cleanup(m.id);
    this.notices.push({ id: m.id, text: `"${m.title || m.fileName || "recording"}": ${why}` });
    if (throwAfter) throw new Fatal(why);
  }

  cleanup(id) {
    this.files.delete(id);
    this.serverHas.delete(id);
    this.speed.delete(id);
    this.active.delete(id);
    for (const k of [...this.memory.keys()]) if (k.startsWith(`${id}/`)) this.memory.delete(k);
  }

  /** Records an error retrying cannot fix and stops this upload (its local data stays until discarded). */
  fail(m, text) {
    this.errors.set(m.id, text);
    throw new Fatal(text);
  }

  /** One API call; 401 -> onUnauthorized() and again. Network errors reject (and are retried by the pump). */
  async request(method, path, body) {
    for (;;) {
      /** @type {Record<string, string>} */
      const headers = { "X-Requested-With": "vault" };
      let payload;
      if (body instanceof Blob) payload = body;
      else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }
      const r = await this.fetch(path, { method, headers, body: payload, credentials: "same-origin", cache: "no-store" });
      if (r.status === 401) {
        await this.onUnauthorized();
        continue;
      }
      if (r.status >= 500 || r.status === 429 || r.status === 408) {
        const err = await errorOf(r);
        throw new Error(err.message ?? `HTTP ${r.status}`);
      }
      return r;
    }
  }
}

async function errorOf(r) {
  try {
    const body = await r.json();
    return body && body.error ? body.error : {};
  } catch {
    return {};
  }
}

/** SHA-256 hex of a Blob (Web Crypto; in browsers only on HTTPS / localhost, which the camera needs anyway). */
export async function sha256Hex(blob) {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- storage adapters

/** In-memory storage: the fallback when IndexedDB is unavailable (and what the tests use). */
export function memoryStorage() {
  /** @type {Map<string, UploadMeta>} */
  const uploads = new Map();
  /** @type {Map<string, Map<number, Blob>>} */
  const chunks = new Map();
  return {
    persistent: false,
    async listUploads() {
      return [...uploads.values()].map((m) => ({ ...m }));
    },
    async getUpload(id) {
      const m = uploads.get(id);
      return m === undefined ? undefined : { ...m };
    },
    async putUpload(meta) {
      uploads.set(meta.id, { ...meta });
    },
    async deleteUpload(id) {
      uploads.delete(id);
      chunks.delete(id);
    },
    async putChunk(id, n, blob) {
      if (!chunks.has(id)) chunks.set(id, new Map());
      /** @type {Map<number, Blob>} */ (chunks.get(id)).set(n, blob);
    },
    async getChunk(id, n) {
      return chunks.get(id)?.get(n);
    },
    async listChunks(id) {
      return [...(chunks.get(id)?.keys() ?? [])].sort((a, b) => a - b);
    },
    async deleteChunk(id, n) {
      chunks.get(id)?.delete(n);
    },
  };
}

/**
 * IndexedDB storage: ONE database "vault-uploads" with two object stores -- "uploads" (key: id -> UploadMeta) and
 * "chunks" (key: [id, n] -> Blob). One database rather than one per recording: listing uploads needs no
 * indexedDB.databases() (missing in older browsers), and deleting an upload is one transaction over both stores.
 * @returns {Promise<UploadStorage & { persistent: boolean }>}
 */
export function openIdbStorage(name = "vault-uploads") {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available"));
      return;
    }
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("uploads")) db.createObjectStore("uploads", { keyPath: "id" });
      if (!db.objectStoreNames.contains("chunks")) db.createObjectStore("chunks");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      /** @param {IDBRequest} req */
      const done = (req) => new Promise((res, rej) => {
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      /** @param {IDBTransaction} tx */
      const committed = (tx) => new Promise((res, rej) => {
        tx.oncomplete = () => res(undefined);
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(tx.error ?? new DOMException("transaction aborted", "AbortError"));
      });
      const range = (id) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
      resolve({
        persistent: true,
        async listUploads() {
          return done(db.transaction("uploads").objectStore("uploads").getAll());
        },
        async getUpload(id) {
          return done(db.transaction("uploads").objectStore("uploads").get(id));
        },
        async putUpload(meta) {
          const tx = db.transaction("uploads", "readwrite");
          tx.objectStore("uploads").put(meta);
          await committed(tx);
        },
        async deleteUpload(id) {
          const tx = db.transaction(["uploads", "chunks"], "readwrite");
          tx.objectStore("uploads").delete(id);
          tx.objectStore("chunks").delete(range(id));
          await committed(tx);
        },
        async putChunk(id, n, blob) {
          // Wait for the COMMIT, not just the request: only then is the chunk really on disk (and a quota error
          // can surface on the transaction).
          const tx = db.transaction("chunks", "readwrite");
          tx.objectStore("chunks").put(blob, [id, n]);
          await committed(tx);
        },
        async getChunk(id, n) {
          return done(db.transaction("chunks").objectStore("chunks").get([id, n]));
        },
        async listChunks(id) {
          const keys = await done(db.transaction("chunks").objectStore("chunks").getAllKeys(range(id)));
          return keys.map((k) => k[1]).sort((a, b) => a - b);
        },
        async deleteChunk(id, n) {
          const tx = db.transaction("chunks", "readwrite");
          tx.objectStore("chunks").delete([id, n]);
          await committed(tx);
        },
      });
    };
  });
}
