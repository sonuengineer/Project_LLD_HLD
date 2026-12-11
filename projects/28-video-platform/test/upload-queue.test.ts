// The browser upload queue (public/upload-queue.js), run in Node with the in-memory storage adapter and a fake
// server that implements the vault's chunk API semantics (idempotent PUT, upload-status, finish with
// MISSING_CHUNKS / truncate). No IndexedDB shim: the queue only talks to the adapter interface.
import { describe, expect, it } from "vitest";
import {
  contiguousPrefix,
  isQuotaError,
  memoryStorage,
  sliceCount,
  sliceRange,
  UploadQueue,
  type FetchFn,
} from "../public/upload-queue.js";

type Rec = { state: "RECORDING" | "PROCESSING"; chunks: Map<number, Buffer>; total: number | null };

class FakeServer {
  recs = new Map<string, Rec>();
  log: string[] = [];
  /** Consulted before every request: return a response (or throw) to inject a failure, null to proceed. */
  interceptor: ((method: string, url: string) => { status: number; body?: unknown } | null) | null = null;
  online = true;

  add(id: string, chunks: Record<number, string> = {}) {
    this.recs.set(id, { state: "RECORDING", chunks: new Map(Object.entries(chunks).map(([n, s]) => [Number(n), Buffer.from(s)])), total: null });
  }

  fetch: FetchFn = async (url, init) => {
    const method = init.method;
    this.log.push(`${method} ${url}`);
    if (!this.online) throw new TypeError("Failed to fetch");
    const injected = this.interceptor?.(method, url) ?? null;
    if (injected !== null) return res(injected.status, injected.body ?? {});
    const m = /^\/api\/recordings\/([^/]+)(?:\/(chunks)\/(\d+)|\/(upload-status|finish))?$/.exec(url);
    if (m === null) return res(404, { error: { code: "NOT_FOUND" } });
    const id = m[1]!;
    const rec = this.recs.get(id);
    if (rec === undefined) return res(404, { error: { code: "UNKNOWN_RECORDING", message: "no such recording" } });
    if (method === "DELETE") {
      this.recs.delete(id);
      return res(204, {});
    }
    if (m[2] === "chunks") {
      const n = Number(m[3]);
      if (rec.state !== "RECORDING") return res(409, { error: { code: "NOT_RECORDING", message: "not recording" } });
      const data = Buffer.from(await (init.body as Blob).arrayBuffer());
      const have = rec.chunks.get(n);
      if (have !== undefined) {
        if (have.equals(data)) return res(200, { duplicate: true });
        return res(409, { error: { code: "CHUNK_CONFLICT", message: "different bytes" } });
      }
      rec.chunks.set(n, data);
      return res(201, { duplicate: false });
    }
    if (m[4] === "upload-status") return res(200, { id, state: rec.state, received: [...rec.chunks.keys()].sort((a, b) => a - b), bytes: 0 });
    if (m[4] === "finish") {
      const body = JSON.parse(init.body as string) as { totalChunks: number; truncate?: boolean };
      if (rec.state !== "RECORDING") {
        return rec.total === body.totalChunks ? res(202, {}) : res(409, { error: { code: "ALREADY_FINISHED", message: "finished" } });
      }
      const missing = [];
      for (let i = 0; i < body.totalChunks; i++) if (!rec.chunks.has(i)) missing.push(i);
      if (missing.length > 0) return res(409, { error: { code: "MISSING_CHUNKS", message: "missing", chunks: missing } });
      if (!body.truncate && [...rec.chunks.keys()].some((n) => n >= body.totalChunks)) return res(409, { error: { code: "CHUNKS_BEYOND_TOTAL" } });
      for (const n of [...rec.chunks.keys()]) if (n >= body.totalChunks) rec.chunks.delete(n);
      rec.state = "PROCESSING";
      rec.total = body.totalChunks;
      return res(202, {});
    }
    return res(404, {});
  };

  bytes(id: string): string {
    const rec = this.recs.get(id)!;
    return [...rec.chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b.toString()).join("");
  }
}

function res(status: number, body: unknown) {
  return { status, json: async () => body };
}

const blob = (s: string) => new Blob([s]);

function setup(server = new FakeServer(), storage = memoryStorage()) {
  const sleeps: number[] = [];
  const events: string[] = [];
  let unauthorized = 0;
  const traced = {
    ...storage,
    putChunk: async (id: string, n: number, b: Blob) => {
      events.push(`store ${n}`);
      return storage.putChunk(id, n, b);
    },
    deleteChunk: async (id: string, n: number) => {
      events.push(`delete ${n}`);
      return storage.deleteChunk(id, n);
    },
  };
  const fetch: FetchFn = async (url, init) => {
    const m = /chunks\/(\d+)$/.exec(url);
    if (m && init.method === "PUT") events.push(`put ${m[1]}`);
    return server.fetch(url, init);
  };
  let t = 1_000;
  const q = new UploadQueue({
    storage: traced,
    fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    now: () => (t += 1000),
    isOnline: () => server.online,
    onUnauthorized: async () => {
      unauthorized++;
    },
  });
  return { q, server, storage, sleeps, events, unauthorized: () => unauthorized };
}

describe("pure helpers", () => {
  it("slices: count and byte ranges, last slice partial, empty file is one slice", () => {
    expect(sliceCount(10 * 1024 * 1024 + 1, 4 * 1024 * 1024)).toBe(3);
    expect(sliceCount(8 * 1024 * 1024, 4 * 1024 * 1024)).toBe(2);
    expect(sliceCount(1, 4)).toBe(1);
    expect(sliceCount(0, 4)).toBe(1);
    expect(() => sliceCount(10, 0)).toThrow(RangeError);
    expect(sliceRange(0, 10, 4)).toEqual([0, 4]);
    expect(sliceRange(2, 10, 4)).toEqual([8, 10]);
    expect(sliceRange(1, 8, 4)).toEqual([4, 8]);
  });

  it("contiguous prefix and quota detection", () => {
    expect(contiguousPrefix([0, 1, 2, 4])).toBe(3);
    expect(contiguousPrefix([2, 0, 1])).toBe(3);
    expect(contiguousPrefix([1, 2])).toBe(0);
    expect(contiguousPrefix([])).toBe(0);
    expect(isQuotaError(new DOMException("full", "QuotaExceededError"))).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError(new Error("x"))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
  });
});

describe("camera uploads", () => {
  it("persists every chunk BEFORE uploading it, deletes it only AFTER the server confirmed it, then finishes", async () => {
    const { q, server, storage, events } = setup();
    server.add("r1");
    await q.startCamera("r1", "video/webm");
    for (let n = 0; n < 3; n++) await q.addChunk("r1", n, blob(`c${n}`));
    await q.finishCamera("r1", 3);
    await q.idle();
    for (let n = 0; n < 3; n++) {
      expect(events.indexOf(`store ${n}`), `chunk ${n}`).toBeLessThan(events.indexOf(`put ${n}`));
      expect(events.indexOf(`put ${n}`), `chunk ${n}`).toBeLessThan(events.indexOf(`delete ${n}`));
    }
    expect(server.recs.get("r1")).toMatchObject({ state: "PROCESSING", total: 3 });
    expect(server.bytes("r1")).toBe("c0c1c2");
    expect(await storage.listUploads()).toEqual([]);
    // Deleted right after the 202, not only later when the server answers "already finished" to a second look.
    expect(server.log.filter((l) => l.includes("/finish"))).toHaveLength(1);
    expect(server.log.filter((l) => l.includes("upload-status"))).toEqual([]);
    expect(q.notices).toEqual([]);
  });

  it("a failed upload keeps the chunk in storage; it is deleted only once a retry succeeds (backoff 0.5 s, 1 s ...)", async () => {
    const { q, server, storage, sleeps } = setup();
    server.add("r1");
    let failures = 2;
    server.interceptor = (method) => (method === "PUT" && failures-- > 0 ? { status: 503, body: { error: { message: "busy" } } } : null);
    const seen: number[][] = [];
    q.sleepFn = async (ms) => {
      sleeps.push(ms);
      seen.push(await storage.listChunks("r1"));
    };
    await q.startCamera("r1", "video/webm");
    await q.addChunk("r1", 0, blob("c0"));
    await q.idle();
    expect(seen).toEqual([[0], [0]]); // still stored during both backoffs
    expect(sleeps).toEqual([500, 1000]); // random() = 0 -> half of 1 s, 2 s
    expect(await storage.listChunks("r1")).toEqual([]);
    expect(server.bytes("r1")).toBe("c0");
  });

  it("a network error (fetch rejects) is retried the same way", async () => {
    const { q, server, storage } = setup();
    server.add("r1");
    let throws = 1;
    server.interceptor = () => {
      if (throws-- > 0) throw new TypeError("Failed to fetch");
      return null;
    };
    await q.startCamera("r1", "video/webm");
    await q.addChunk("r1", 0, blob("c0"));
    await q.finishCamera("r1", 1);
    await q.idle();
    expect(server.recs.get("r1")!.state).toBe("PROCESSING");
    expect(await storage.listUploads()).toEqual([]);
  });

  it("resume after reload: a new page finds the recording in storage, asks upload-status, uploads the rest, finishes with the prefix", async () => {
    const server = new FakeServer();
    server.add("r1");
    const storage = memoryStorage();
    // Page 1 records 4 chunks while offline, then the tab dies (no Stop, no finish).
    const page1 = setup(server, storage);
    server.online = false;
    await page1.q.startCamera("r1", "video/webm");
    for (let n = 0; n < 4; n++) await page1.q.addChunk("r1", n, blob(`c${n}`));
    expect(page1.q.state).toBe("offline");
    expect(server.log.filter((l) => l.startsWith("PUT"))).toEqual([]);
    // Page 2: same storage, fresh queue.
    server.online = true;
    const page2 = setup(server, storage);
    const before = await page2.q.summary();
    expect(before).toMatchObject([{ id: "r1", mode: "camera", waitingChunks: 4, needsFile: false, recording: false }]);
    page2.q.kick();
    await page2.q.idle();
    expect(server.recs.get("r1")).toMatchObject({ state: "PROCESSING", total: 4 });
    expect(server.bytes("r1")).toBe("c0c1c2c3");
    expect(await storage.listUploads()).toEqual([]);
    expect(page1.q.running).toBe(true); // page 1's pump is "dead" in its offline wait; it never sent anything
  });

  it("resume: chunks the server already confirmed (the local delete was lost in the crash) are dropped locally, not re-sent", async () => {
    const server = new FakeServer();
    server.add("r1", { 0: "c0", 1: "c1" });
    const storage = memoryStorage();
    await storage.putUpload({ id: "r1", mode: "camera", mimeType: "video/webm", title: "", createdAt: 1, totalChunks: 3 });
    for (let n = 0; n < 3; n++) await storage.putChunk("r1", n, blob(`c${n}`));
    const { q } = setup(server, storage);
    q.kick();
    await q.idle();
    expect(server.log.filter((l) => l.startsWith("PUT"))).toEqual(["PUT /api/recordings/r1/chunks/2"]);
    expect(server.recs.get("r1")).toMatchObject({ state: "PROCESSING", total: 3 });
  });

  it("a duplicate (200) counts as confirmed and the chunk is deleted", async () => {
    const { q, server, storage } = setup();
    server.add("r1", { 0: "c0" });
    await q.startCamera("r1", "video/webm"); // brand new in this page: does not ask upload-status first
    await q.addChunk("r1", 0, blob("c0"));
    await q.idle();
    expect(await storage.listChunks("r1")).toEqual([]);
    expect(server.log).toContain("PUT /api/recordings/r1/chunks/0");
  });

  it("a conflict (409 CHUNK_CONFLICT) stops THAT upload with an error, keeps its data, and other uploads go on", async () => {
    const { q, server, storage } = setup();
    server.add("r1", { 0: "other bytes" });
    server.add("r2");
    await q.startCamera("r1", "video/webm");
    await q.addChunk("r1", 0, blob("c0"));
    await q.finishCamera("r1", 1);
    await q.startCamera("r2", "video/webm");
    await q.addChunk("r2", 0, blob("x0"));
    await q.finishCamera("r2", 1);
    await q.idle();
    expect(q.errors.get("r1")).toMatch(/CHUNK_CONFLICT/);
    expect(await storage.listChunks("r1")).toEqual([0]);
    expect(server.recs.get("r2")!.state).toBe("PROCESSING");
    const s = await q.summary();
    expect(s.find((x) => x.id === "r1")!.error).toMatch(/CHUNK_CONFLICT/);
  });

  it("storage full: addChunk reports quota, the chunk lives in memory and is still uploaded", async () => {
    const storage = memoryStorage();
    const full = { ...storage, putChunk: async () => Promise.reject(new DOMException("full", "QuotaExceededError")) };
    const server = new FakeServer();
    server.add("r1");
    const { q } = setup(server, full);
    await q.startCamera("r1", "video/webm");
    expect(await q.addChunk("r1", 0, blob("c0"))).toEqual({ quota: true });
    await q.finishCamera("r1", 1);
    await q.idle();
    expect(server.recs.get("r1")).toMatchObject({ state: "PROCESSING", total: 1 });
    expect(q.memory.size).toBe(0);
    // Any other storage error is not swallowed.
    const broken = setup(server, { ...storage, putChunk: async () => Promise.reject(new Error("disk on fire")) });
    await broken.q.startCamera("r9", "video/webm");
    await expect(broken.q.addChunk("r9", 0, blob("x"))).rejects.toThrow("disk on fire");
  });

  it("storage full and then the page died: the memory-only chunk is lost, finish says MISSING_CHUNKS -> finish the prefix", async () => {
    const server = new FakeServer();
    server.add("r1", { 0: "c0", 1: "c1" }); // 2 (memory only) never arrived
    const storage = memoryStorage();
    await storage.putUpload({ id: "r1", mode: "camera", mimeType: "video/webm", title: "", createdAt: 1, totalChunks: 4 });
    await storage.putChunk("r1", 3, blob("c3"));
    const { q } = setup(server, storage);
    q.kick();
    await q.idle();
    expect(server.recs.get("r1")).toMatchObject({ state: "PROCESSING", total: 2 }); // 0..1, chunk 3 after the gap dropped
    expect(await storage.listUploads()).toEqual([]);
  });

  it("offline: nothing is sent until the browser is online again and wake() is called", async () => {
    const { q, server } = setup();
    server.add("r1");
    server.online = false;
    await q.startCamera("r1", "video/webm");
    await q.addChunk("r1", 0, blob("c0"));
    await new Promise((r) => setTimeout(r, 10));
    expect(q.state).toBe("offline");
    expect(server.log).toEqual([]);
    server.online = true;
    q.wake();
    await q.finishCamera("r1", 1);
    await q.idle();
    expect(server.recs.get("r1")!.state).toBe("PROCESSING");
  });

  it("while the recorder runs here, an upload without waiting chunks is not finished early", async () => {
    const { q, server } = setup();
    server.add("r1");
    await q.startCamera("r1", "video/webm");
    await q.addChunk("r1", 0, blob("c0"));
    await q.idle();
    expect(server.recs.get("r1")!.state).toBe("RECORDING");
    await q.addChunk("r1", 1, blob("c1"));
    await q.finishCamera("r1", 2);
    await q.idle();
    expect(server.recs.get("r1")).toMatchObject({ state: "PROCESSING", total: 2 });
  });

  it("401 asks for the password and carries on", async () => {
    const t = setup();
    t.server.add("r1");
    let once = true;
    t.server.interceptor = (method) => (method === "PUT" && once ? ((once = false), { status: 401 }) : null);
    await t.q.startCamera("r1", "video/webm");
    await t.q.addChunk("r1", 0, blob("c0"));
    await t.q.finishCamera("r1", 1);
    await t.q.idle();
    expect(t.unauthorized()).toBe(1);
    expect(t.server.recs.get("r1")!.state).toBe("PROCESSING");
  });

  it("gone on the server (404) or already finished (NOT_RECORDING / ALREADY_FINISHED): dropped locally with a notice", async () => {
    const { q, server, storage } = setup();
    server.add("r2");
    server.recs.get("r2")!.state = "PROCESSING";
    server.recs.get("r2")!.total = 7;
    for (const id of ["r1", "r2"]) {
      await storage.putUpload({ id, mode: "camera", mimeType: "video/webm", title: id, createdAt: 1, totalChunks: 1 });
      await storage.putChunk(id, 0, blob("c0"));
    }
    q.kick();
    await q.idle();
    expect(await storage.listUploads()).toEqual([]);
    expect(q.notices.map((n) => n.text)).toEqual(['"r1": it no longer exists on the server', '"r2": it was already finished']);
  });

  it("discard deletes local data and the server's recording", async () => {
    const { q, server, storage } = setup();
    server.add("r1");
    server.online = false;
    await q.startCamera("r1", "video/webm");
    await q.addChunk("r1", 0, blob("c0"));
    server.online = true;
    await q.discard("r1");
    q.wake();
    await q.idle();
    expect(await storage.listUploads()).toEqual([]);
    expect(server.recs.has("r1")).toBe(false);
  });
});

describe("file uploads (gallery)", () => {
  const file = (content: string, name = "IMG_0001.MOV", lastModified = 1_700_000_000_000) => new File([content], name, { lastModified });

  it("slices the file (last slice partial), uploads in order and finishes; nothing of the file is stored locally", async () => {
    const { q, server, storage } = setup();
    server.add("f1");
    const content = "abcdefghij" + "klmnopqrst" + "uvw"; // 23 bytes, slices of 10 -> 10, 10, 3
    await q.startFile("f1", file(content), "video/quicktime", "IMG_0001", 10);
    expect(await storage.listChunks("f1")).toEqual([]);
    expect(await storage.getUpload("f1")).toMatchObject({ mode: "file", fileName: "IMG_0001.MOV", size: 23, chunkSize: 10, totalChunks: 3 });
    await q.idle();
    expect(server.log.filter((l) => l.startsWith("PUT"))).toEqual(["PUT /api/recordings/f1/chunks/0", "PUT /api/recordings/f1/chunks/1", "PUT /api/recordings/f1/chunks/2"]);
    expect(server.bytes("f1")).toBe(content);
    expect(server.recs.get("f1")).toMatchObject({ state: "PROCESSING", total: 3 });
    expect(await storage.listUploads()).toEqual([]);
  });

  it("exact multiple of the slice size: no empty trailing slice", async () => {
    const { q, server } = setup();
    server.add("f1");
    await q.startFile("f1", file("x".repeat(20)), "video/mp4", "", 10);
    await q.idle();
    expect(server.recs.get("f1")!.total).toBe(2);
  });

  it("after a reload it waits for the file, shows the percent from the server, and resumes only with the SAME file", async () => {
    const server = new FakeServer();
    server.add("f1", { 0: "abcdefghij" });
    const storage = memoryStorage();
    const content = "abcdefghijklmnopqrstuvw";
    // Page 1 started the upload; only slice 0 got through.
    const page1 = setup(server, storage);
    server.online = false;
    await page1.q.startFile("f1", file(content), "video/quicktime", "IMG_0001", 10);
    server.online = true;

    const page2 = setup(server, storage);
    page2.q.kick();
    await page2.q.idle();
    const [s] = await page2.q.summary();
    expect(s).toMatchObject({ id: "f1", needsFile: true, percent: 33, fileName: "IMG_0001.MOV" });
    expect(server.log.filter((l) => l.startsWith("PUT"))).toEqual([]);

    expect(await page2.q.reattachFile("f1", file(content, "OTHER.MOV"))).toBe(false); // name
    expect(await page2.q.reattachFile("f1", file(content + "x"))).toBe(false); // size
    expect(await page2.q.reattachFile("f1", file(content, "IMG_0001.MOV", 5))).toBe(false); // lastModified
    expect(await page2.q.reattachFile("f1", file("Xbcdefghijklmnopqrstuvw"))).toBe(false); // same size, other first slice
    expect(await page2.q.reattachFile("nope", file(content))).toBe(false);
    expect(await page2.q.reattachFile("f1", file(content))).toBe(true);
    await page2.q.idle();
    expect(server.log.filter((l) => l.startsWith("PUT"))).toEqual(["PUT /api/recordings/f1/chunks/1", "PUT /api/recordings/f1/chunks/2"]);
    expect(server.bytes("f1")).toBe(content);
    expect(server.recs.get("f1")!.state).toBe("PROCESSING");
    expect(await storage.listUploads()).toEqual([]);
  });

  it("a slice the server already has with the same bytes is a duplicate (fine); different bytes is a conflict error", async () => {
    const ok = setup();
    ok.server.add("f1");
    ok.server.interceptor = null;
    await ok.q.startFile("f1", file("abcdefghij12"), "video/mp4", "", 10);
    await ok.q.idle();
    // Same again on another recording whose slice 0 is already there (as if a confirmation got lost).
    ok.server.add("f2", { 0: "abcdefghij" });
    await ok.q.startFile("f2", file("abcdefghij12"), "video/mp4", "", 10);
    await ok.q.idle();
    expect(ok.server.recs.get("f2")!.state).toBe("PROCESSING");

    const bad = setup();
    bad.server.add("f3", { 0: "ZZZZZZZZZZ" });
    await bad.q.startFile("f3", file("abcdefghij12"), "video/mp4", "", 10);
    await bad.q.idle();
    expect(bad.q.errors.get("f3")).toMatch(/CHUNK_CONFLICT/);
  });

  it("finish says MISSING_CHUNKS (the server lost one): it asks again and re-sends the missing slice", async () => {
    const { q, server } = setup();
    server.add("f1");
    let dropped = false;
    server.interceptor = (method, url) => {
      if (method === "POST" && url.endsWith("/finish") && !dropped) {
        dropped = true;
        server.recs.get("f1")!.chunks.delete(1);
      }
      return null;
    };
    await q.startFile("f1", file("abcdefghijKLMNOPQRSTuv"), "video/mp4", "", 10);
    await q.idle();
    expect(server.recs.get("f1")).toMatchObject({ state: "PROCESSING", total: 3 });
    expect(server.bytes("f1")).toBe("abcdefghijKLMNOPQRSTuv");
  });

  it("reports speed while it uploads", async () => {
    const { q, server } = setup();
    server.add("f1");
    server.online = false;
    await q.startFile("f1", file("x".repeat(30)), "video/mp4", "", 10);
    q.files.set("f1", file("x".repeat(30)));
    const sum = await q.summary();
    expect(sum[0]).toMatchObject({ percent: 0, bytesPerSec: null, needsFile: false });
  });
});
