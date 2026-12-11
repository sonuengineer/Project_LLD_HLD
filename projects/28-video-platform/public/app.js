// Video vault web app: plain JS, no build step. Views: login (overlay), record, my videos, watch.
// Every request: same-origin cookie + the X-Requested-With header the server requires on state changes.
"use strict";

const HLS_SRC = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";
const HLS_SRI = "sha384-9v3HcdYrO3D+OPDTjZ40RXocgE4GtXVCd3/mCS62JsM93JXgI1afJVuwjFvsu6ni";
const TIMESLICE_MS = 3000;
const PENDING_KEY = "vault.pendingRecording";
// vp8 before vp9: much cheaper to encode in real time on a phone. Then mp4 (iPhone Safari).
const MIME_CANDIDATES = [
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp9,opus",
  "video/webm",
  "video/mp4;codecs=avc1,mp4a.40.2",
  "video/mp4",
];

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ API

class ApiError extends Error {
  constructor(status, body) {
    super((body && body.message) || `HTTP ${status}`);
    this.status = status;
    this.code = body && body.code;
    this.body = body || {};
  }
}

let loginWaiters = [];

async function api(method, path, body, { timeoutMs = 30000 } = {}) {
  const headers = { "X-Requested-With": "vault" };
  let payload;
  if (body instanceof Blob) {
    payload = body;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, { method, headers, body: payload, credentials: "same-origin", cache: "no-store", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error);
  return data;
}

/** Shows the login overlay (without leaving the current view) and resolves once logged in. */
function needLogin() {
  $("login").hidden = false;
  $("password").focus();
  return new Promise((resolve) => loginWaiters.push(resolve));
}

/** api() that, on 401, asks for the password and tries again. */
async function authed(method, path, body, opts) {
  for (;;) {
    try {
      return await api(method, path, body, opts);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        await needLogin();
        continue;
      }
      throw e;
    }
  }
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const status = $("login-status");
  status.textContent = "Checking...";
  try {
    await api("POST", "/api/login", { password: $("password").value });
    $("password").value = "";
    status.textContent = "";
    $("login").hidden = true;
    $("topbar").hidden = false;
    const waiters = loginWaiters;
    loginWaiters = [];
    for (const w of waiters) w();
  } catch (e) {
    if (e.code === "LOGIN_LOCKED") status.textContent = `Too many attempts. Try again in ${Math.ceil(e.body.retryAfterSec / 60)} min.`;
    else if (e.code === "LOGIN_FAILED") status.textContent = "Wrong password.";
    else status.textContent = `Could not log in: ${e.message}`;
  }
});

$("logout").addEventListener("click", async () => {
  if (recorder && recorder.state !== "inactive") return alert("Stop the recording first.");
  await api("POST", "/api/logout").catch(() => {});
  location.hash = "#/videos";
  $("topbar").hidden = true;
  await needLogin();
  $("topbar").hidden = false;
  route();
});

// ------------------------------------------------------------------ helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtDuration(sec) {
  if (sec == null) return "";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

function fmtDate(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function fmtBytes(n) {
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const titleOf = (r) => r.title || `Recording ${fmtDate(r.createdAt)}`;

function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

// ------------------------------------------------------------------ upload queue

/**
 * Uploads chunks strictly in order, one at a time. A failure is retried with exponential backoff (1 s, 2 s, 4 s
 * ... up to 30 s, with jitter) for as long as the page is open: the chunk stays in memory until the server has it.
 * A 401 asks for the password and carries on. Only answers that retrying cannot fix stop the queue.
 */
class Uploader {
  constructor(id, onChange) {
    this.id = id;
    this.onChange = onChange;
    this.queue = [];
    this.running = false;
    this.failures = 0;
    this.fatal = null;
    this.lastError = "";
    this.uploaded = 0;
    this.drainWaiters = [];
    this.wakeUp = null;
  }

  push(n, blob) {
    this.queue.push({ n, blob });
    this.onChange(this);
    void this.run();
  }

  get waiting() {
    return this.queue.length;
  }

  /** Cuts a backoff wait short (the browser says it is back online). */
  wake() {
    if (this.wakeUp) this.wakeUp();
  }

  drained() {
    if (this.fatal) return Promise.reject(this.fatal);
    if (this.queue.length === 0 && !this.running) return Promise.resolve();
    return new Promise((resolve, reject) => this.drainWaiters.push({ resolve, reject }));
  }

  async run() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length > 0 && !this.fatal) {
      const item = this.queue[0];
      try {
        await api("PUT", `/api/recordings/${this.id}/chunks/${item.n}`, item.blob, { timeoutMs: 120000 });
        this.queue.shift();
        this.uploaded++;
        this.failures = 0;
        this.lastError = "";
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          this.lastError = "logged out -- log in to continue uploading";
          this.onChange(this);
          await needLogin();
          continue;
        }
        if (e instanceof ApiError && [400, 404, 409, 413].includes(e.status)) {
          this.fatal = e; // CHUNK_CONFLICT, NOT_RECORDING, too large, deleted: retrying cannot help
          break;
        }
        // Network error, timeout, 5xx, 507 (disk full): wait and try the same chunk again.
        this.failures++;
        this.lastError = e instanceof ApiError ? e.message : "network problem";
        const delay = Math.min(30000, 1000 * 2 ** (this.failures - 1)) * (0.5 + Math.random() * 0.5);
        this.onChange(this);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, delay);
          this.wakeUp = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.wakeUp = null;
      }
      this.onChange(this);
    }
    this.running = false;
    this.onChange(this);
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const w of waiters) (this.fatal ? w.reject(this.fatal) : w.resolve());
  }
}

// ------------------------------------------------------------------ record view

let stream = null;
let facing = "environment";
let recorder = null;
let uploader = null;
let nextIndex = 0;
let timerHandle = null;
let startedAt = 0;
let wakeLock = null;

function pickMimeType() {
  if (typeof MediaRecorder === "undefined") return null;
  for (const t of MIME_CANDIDATES) if (MediaRecorder.isTypeSupported(t)) return t;
  return null;
}

function setRecordStatus(text) {
  $("record-status").textContent = text;
}

function renderUpload(u) {
  if (!u) {
    $("upload-status").textContent = "";
    return;
  }
  const parts = [`${u.uploaded} chunk(s) uploaded`];
  if (u.waiting > 0) parts.push(`${u.waiting} chunk(s) waiting`);
  if (u.lastError) parts.push(`retrying: ${u.lastError}`);
  if (u.fatal) parts.push(`upload stopped: ${u.fatal.message}`);
  $("upload-status").textContent = parts.join(" -- ");
}

window.addEventListener("online", () => uploader && uploader.wake());

async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setRecordStatus("This browser cannot use the camera here (it needs HTTPS).");
    return;
  }
  stopCamera();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (e) {
    setRecordStatus(`Camera/microphone not available: ${e.message}`);
    return;
  }
  $("preview").srcObject = stream;
  $("flip").disabled = false;
  $("rec-start").disabled = pickMimeType() === null;
  $("camera-on").hidden = true;
  setRecordStatus(pickMimeType() === null ? "This browser cannot record video." : "Ready.");
}

function stopCamera() {
  if (stream) for (const t of stream.getTracks()) t.stop();
  stream = null;
  $("preview").srcObject = null;
  $("flip").disabled = true;
  $("rec-start").disabled = true;
  $("camera-on").hidden = false;
}

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator) {
      wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch {
    wakeLock = null; // battery saver, or not allowed: recording still works
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && recorder && recorder.state === "recording") void requestWakeLock();
});

async function startRecording() {
  const mimeType = pickMimeType();
  if (!stream || !mimeType) return;
  $("rec-start").disabled = true;
  setRecordStatus("Starting...");
  let rec;
  try {
    rec = await authed("POST", "/api/recordings", { mimeType });
  } catch (e) {
    setRecordStatus(`Could not start: ${e.message}`);
    $("rec-start").disabled = false;
    return;
  }
  localStorage.setItem(PENDING_KEY, JSON.stringify({ id: rec.id, startedAt: Date.now() }));
  nextIndex = 0;
  uploader = new Uploader(rec.id, renderUpload);
  recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2500000, audioBitsPerSecond: 128000 });
  recorder.addEventListener("dataavailable", (e) => {
    if (e.data && e.data.size > 0) uploader.push(nextIndex++, e.data);
  });
  recorder.addEventListener("stop", () => void afterStop(rec.id));
  recorder.addEventListener("error", (e) => setRecordStatus(`Recorder error: ${e.error ? e.error.message : "unknown"}`));
  recorder.start(TIMESLICE_MS);
  startedAt = Date.now();
  $("rec-indicator").hidden = false;
  $("rec-start").hidden = true;
  $("rec-stop").hidden = false;
  $("flip").disabled = true;
  timerHandle = setInterval(() => {
    $("rec-timer").textContent = fmtDuration((Date.now() - startedAt) / 1000).padStart(5, "0");
  }, 500);
  setRecordStatus("Recording.");
  void requestWakeLock();
}

function stopRecording() {
  if (recorder && recorder.state !== "inactive") {
    $("rec-stop").disabled = true;
    setRecordStatus("Stopping...");
    recorder.stop(); // fires a last dataavailable, then "stop"
  }
}

async function afterStop(id) {
  clearInterval(timerHandle);
  $("rec-indicator").hidden = true;
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
  const total = nextIndex;
  try {
    setRecordStatus(uploader.waiting > 0 ? `Uploading the last ${uploader.waiting} chunk(s)... keep this page open.` : "Finishing...");
    await uploader.drained();
    if (total === 0) {
      await authed("DELETE", `/api/recordings/${id}`);
      setRecordStatus("Nothing was recorded.");
    } else {
      await authed("POST", `/api/recordings/${id}/finish`, { totalChunks: total });
      setRecordStatus("Uploaded. Processing on the server -- it will appear in My videos.");
    }
    localStorage.removeItem(PENDING_KEY);
    resetRecordControls();
    if (total > 0) location.hash = "#/videos";
  } catch (e) {
    setRecordStatus(`Could not finish: ${e.message}. Reopen this page to finish what was uploaded.`);
    resetRecordControls();
  }
}

function resetRecordControls() {
  recorder = null;
  $("rec-stop").hidden = true;
  $("rec-stop").disabled = false;
  $("rec-start").hidden = false;
  $("rec-start").disabled = !stream;
  $("flip").disabled = !stream;
}

$("camera-on").addEventListener("click", () => void startCamera());
$("flip").addEventListener("click", () => {
  facing = facing === "environment" ? "user" : "environment";
  void startCamera();
});
$("rec-start").addEventListener("click", () => void startRecording());
$("rec-stop").addEventListener("click", stopRecording);
window.addEventListener("beforeunload", (e) => {
  if ((recorder && recorder.state !== "inactive") || (uploader && uploader.waiting > 0)) {
    e.preventDefault();
    e.returnValue = "";
  }
});

/** A recording from an earlier visit that never got finished (tab closed, phone died, crash). */
async function checkPending() {
  const banner = $("pending-banner");
  banner.hidden = true;
  const raw = localStorage.getItem(PENDING_KEY);
  if (!raw || recorder) return;
  let pending;
  try {
    pending = JSON.parse(raw);
  } catch {
    localStorage.removeItem(PENDING_KEY);
    return;
  }
  let status;
  try {
    status = await authed("GET", `/api/recordings/${pending.id}/upload-status`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) localStorage.removeItem(PENDING_KEY);
    return;
  }
  if (status.state !== "RECORDING") {
    localStorage.removeItem(PENDING_KEY);
    return;
  }
  let prefix = 0;
  while (status.received[prefix] === prefix) prefix++;
  $("pending-text").textContent =
    `An unfinished recording from ${fmtDate(pending.startedAt)}: ${prefix} chunk(s) (about ${fmtDuration((prefix * TIMESLICE_MS) / 1000)}) reached the server.`;
  banner.hidden = false;
  $("pending-finish").disabled = prefix === 0;
  $("pending-finish").onclick = async () => {
    try {
      await authed("POST", `/api/recordings/${pending.id}/finish`, { totalChunks: prefix, truncate: true });
      localStorage.removeItem(PENDING_KEY);
      location.hash = "#/videos";
    } catch (e) {
      $("pending-text").textContent = `Could not finish it: ${e.message}`;
    }
  };
  $("pending-discard").onclick = async () => {
    if (!confirm("Delete the unfinished recording?")) return;
    await authed("DELETE", `/api/recordings/${pending.id}`).catch(() => {});
    localStorage.removeItem(PENDING_KEY);
    banner.hidden = true;
  };
}

// ------------------------------------------------------------------ videos view

let pollHandle = null;

async function showVideos() {
  clearTimeout(pollHandle);
  const list = $("video-list");
  let items;
  try {
    items = await authed("GET", "/api/recordings");
  } catch (e) {
    $("videos-status").textContent = `Could not load: ${e.message}`;
    return;
  }
  $("videos-status").textContent = items.length === 0 ? "Nothing here yet. Record something." : "";
  list.replaceChildren(
    ...items.map((r) => {
      const thumb = el("div", { class: "thumb" });
      if (r.thumbUrl) thumb.append(el("img", { src: r.thumbUrl, alt: "", loading: "lazy" }));
      else if (r.state === "PROCESSING") thumb.append(el("div", { class: "spinner", "aria-label": "processing" }));
      else thumb.textContent = r.state === "RECORDING" ? "not finished" : r.state.toLowerCase();
      const meta = el("div", { class: "meta" }, [
        el("div", { class: "t", text: titleOf(r) }),
        el("div", { class: "small", text: `${fmtDate(r.createdAt)}${r.durationSec != null ? ` -- ${fmtDuration(r.durationSec)}` : ""}` }),
      ]);
      if (r.state !== "READY") meta.append(el("span", { class: `badge ${r.state}`, text: r.state.toLowerCase() }));
      return el("li", {}, [el("a", { href: `#/watch/${r.id}` }, [thumb, meta])]);
    }),
  );
  if (items.some((r) => r.state === "PROCESSING") && currentView() === "videos") {
    pollHandle = setTimeout(() => void showVideos(), 3000);
  }
}

$("refresh").addEventListener("click", () => void showVideos());

// ------------------------------------------------------------------ watch view

let hls = null;
let hlsLoading = null;
let watchPoll = null;

function loadHlsJs() {
  if (window.Hls) return Promise.resolve(window.Hls);
  hlsLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = HLS_SRC;
    s.integrity = HLS_SRI;
    s.crossOrigin = "anonymous";
    s.onload = () => resolve(window.Hls);
    s.onerror = () => {
      hlsLoading = null;
      reject(new Error("could not load the player library"));
    };
    document.head.append(s);
  });
  return hlsLoading;
}

function stopPlayer() {
  if (hls) hls.destroy();
  hls = null;
  const v = $("player");
  v.removeAttribute("src");
  v.load();
}

async function attachPlayer(url) {
  const video = $("player");
  const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") !== "";
  // iPhone/iPad Safari: no plain MediaSource, native HLS works -> use it (and do not download hls.js at all).
  if (!window.MediaSource && nativeHls) {
    video.src = url;
    return;
  }
  try {
    const Hls = await loadHlsJs();
    if (Hls && Hls.isSupported()) {
      hls = new Hls({ xhrSetup: (xhr) => (xhr.withCredentials = true) });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (data.fatal) $("watch-status").textContent = `Playback error: ${data.details}`;
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      return;
    }
  } catch (e) {
    if (!nativeHls) {
      $("watch-status").textContent = `Cannot play: ${e.message}`;
      return;
    }
  }
  if (nativeHls) video.src = url;
  else $("watch-status").textContent = "This browser cannot play HLS video.";
}

async function showWatch(id) {
  clearTimeout(watchPoll);
  stopPlayer();
  $("watch-status").textContent = "";
  let r;
  try {
    r = await authed("GET", `/api/recordings/${id}`);
  } catch (e) {
    $("watch-title").textContent = "Not found";
    $("watch-meta").textContent = e.message;
    return;
  }
  $("watch-title").textContent = titleOf(r);
  const bits = [fmtDate(r.createdAt)];
  if (r.durationSec != null) bits.push(fmtDuration(r.durationSec));
  if (r.width) bits.push(`${r.width}x${r.height}`);
  bits.push(fmtBytes(r.bytes) + " uploaded");
  $("watch-meta").textContent = bits.join(" -- ");
  $("retry").hidden = r.state !== "FAILED";
  $("player").hidden = r.state !== "READY";
  if (r.state === "READY") {
    if (r.thumbUrl) $("player").poster = r.thumbUrl;
    await attachPlayer(r.playlistUrl);
  } else if (r.state === "PROCESSING") {
    $("watch-status").textContent = `Processing on the server (attempt ${Math.max(1, r.attempts)})...`;
    watchPoll = setTimeout(() => currentView() === "watch" && void showWatch(id), 3000);
  } else if (r.state === "FAILED") {
    $("watch-status").textContent = `Processing failed: ${r.error || "unknown error"}`;
  } else {
    $("watch-status").textContent = "This recording was never finished. Open Record to finish or discard it.";
  }
  $("rename").onclick = async () => {
    const title = prompt("New title", r.title);
    if (title === null) return;
    try {
      r = await authed("PATCH", `/api/recordings/${id}`, { title });
      $("watch-title").textContent = titleOf(r);
    } catch (e) {
      alert(`Could not rename: ${e.message}`);
    }
  };
  $("delete").onclick = async () => {
    if (!confirm(`Delete "${titleOf(r)}" for good?`)) return;
    stopPlayer();
    try {
      await authed("DELETE", `/api/recordings/${id}`);
      location.hash = "#/videos";
    } catch (e) {
      alert(`Could not delete: ${e.message}`);
    }
  };
  $("retry").onclick = async () => {
    try {
      await authed("POST", `/api/recordings/${id}/retry`);
      void showWatch(id);
    } catch (e) {
      alert(`Could not retry: ${e.message}`);
    }
  };
}

// ------------------------------------------------------------------ routing

function currentView() {
  const h = location.hash;
  if (h.startsWith("#/watch/")) return "watch";
  if (h === "#/record") return "record";
  return "videos";
}

function route() {
  const view = currentView();
  for (const v of ["record", "videos", "watch"]) $(`view-${v}`).hidden = v !== view;
  for (const a of document.querySelectorAll("[data-nav]")) a.classList.toggle("active", a.dataset.nav === view);
  if (view !== "watch") stopPlayer();
  if (view !== "record" && !recorder) stopCamera();
  if (view === "videos") void showVideos();
  if (view === "record") void checkPending();
  if (view === "watch") {
    const id = location.hash.slice("#/watch/".length);
    if (/^[0-9a-f]{32}$/.test(id)) void showWatch(id);
  }
}

window.addEventListener("hashchange", route);

(async function boot() {
  try {
    await api("GET", "/api/session");
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) {
      document.body.textContent = `Server not reachable: ${e.message}`;
      return;
    }
    await needLogin();
  }
  $("topbar").hidden = false;
  if (!location.hash) location.hash = localStorage.getItem(PENDING_KEY) ? "#/record" : "#/videos";
  route();
})();
