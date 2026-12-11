// Video vault web app: plain JS (an ES module), no build step. Views: login (overlay), record, my vault (videos +
// photos), watch (a video), viewer (photos, full screen). Uploads of every kind go through ONE queue
// (upload-queue.js): camera chunks are persisted in IndexedDB before they are sent; gallery files are sliced from
// the File and only their metadata is persisted.
import { FILE_CHUNK_BYTES, memoryStorage, openIdbStorage, UploadQueue } from "./upload-queue.js";

const HLS_SRC = "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js";
const HLS_SRI = "sha384-9v3HcdYrO3D+OPDTjZ40RXocgE4GtXVCd3/mCS62JsM93JXgI1afJVuwjFvsu6ni";
const TIMESLICE_MS = 3000;
const LEGACY_PENDING_KEY = "vault.pendingRecording"; // stage 1's "finish it" note, migrated into the queue once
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
  if (body !== undefined) {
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
  if (n == null) return "?";
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

const titleOf = (r) => r.title || `${r.kind === "photo" ? "Photo" : "Recording"} ${fmtDate(r.createdAt)}`;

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

async function refreshStorage() {
  try {
    const s = await authed("GET", "/api/storage");
    $("storage").textContent = `${fmtBytes(s.usedBytes)} used -- ${fmtBytes(s.freeBytes)} free`;
  } catch {
    $("storage").textContent = "";
  }
}

// ------------------------------------------------------------------ upload queue

let storage;
try {
  storage = await openIdbStorage();
} catch {
  storage = memoryStorage(); // private mode / very old browser: uploads still work, but do not survive a reload
}
const queue = new UploadQueue({
  storage,
  fetch: (url, init) => fetch(url, init),
  onUnauthorized: () => needLogin(),
  isOnline: () => navigator.onLine,
  onChange: () => scheduleUploadsRender(),
});

let renderPending = false;
function scheduleUploadsRender() {
  if (renderPending) return;
  renderPending = true;
  setTimeout(() => {
    renderPending = false;
    void renderUploads();
    void renderRecordUpload();
  }, 250);
}

let pickAgainFor = null;
$("pick-again").addEventListener("change", async () => {
  const file = $("pick-again").files[0];
  $("pick-again").value = "";
  if (!file || !pickAgainFor) return;
  const ok = await queue.reattachFile(pickAgainFor, file);
  $("uploads-notice").textContent = ok ? "" : `"${file.name}" is not the same file (name, size, date or content differ).`;
});

let lastUploadCount = 0;
async function renderUploads() {
  const items = (await queue.summary()).filter((s) => !s.recording);
  const banner = $("uploads-banner");
  banner.hidden = items.length === 0 && queue.notices.length === 0;
  $("uploads-title").textContent = items.length === 0 ? "" : `${items.length} upload(s) waiting${queue.state === "offline" ? " (offline)" : queue.state === "backoff" ? ` (retrying: ${queue.lastError})` : ""}`;
  $("uploads-resume").hidden = items.length === 0;
  $("uploads-list").replaceChildren(
    ...items.map((s) => {
      const li = el("li");
      let text;
      if (s.error) text = `${s.fileName || titleOrDate(s)}: stopped -- ${s.error}`;
      else if (s.mode === "camera") text = `Recording from ${fmtDate(s.createdAt)}: ${s.waitingChunks} piece(s) waiting to upload`;
      else if (s.needsFile) text = `Upload of ${s.fileName} paused${s.percent != null ? ` at ${s.percent}%` : ""} -- pick the same file again to continue`;
      else text = `${s.fileName}: ${s.percent ?? 0}%${s.bytesPerSec ? ` (${(s.bytesPerSec / 1024 / 1024).toFixed(1)} MB/s)` : ""}`;
      li.append(el("span", { text }));
      if (s.needsFile && !s.error) {
        const pick = el("button", { type: "button", class: "link", text: "Pick file" });
        pick.onclick = () => {
          pickAgainFor = s.id;
          $("pick-again").click();
        };
        li.append(pick);
      }
      const discard = el("button", { type: "button", class: "link", text: "Discard" });
      discard.onclick = async () => {
        if (confirm("Give up on this upload? What reached the server is deleted too.")) await queue.discard(s.id);
      };
      li.append(discard);
      return li;
    }),
  );
  $("uploads-notice").textContent = queue.notices.slice(-3).map((n) => n.text).join(" -- ");
  if (items.length < lastUploadCount && currentView() === "videos") void showVideos(); // something finished
  lastUploadCount = items.length;
}

const titleOrDate = (s) => s.title || fmtDate(s.createdAt);

$("uploads-resume").addEventListener("click", () => {
  queue.wake();
  queue.kick();
});
window.addEventListener("online", () => {
  queue.wake();
  queue.kick();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  queue.wake();
  queue.kick();
  if (recorder && recorder.state === "recording") void requestWakeLock();
});

/** Ask the browser not to evict our IndexedDB under storage pressure (best effort; Chrome may grant silently). */
let persistAsked = false;
function askPersist() {
  if (persistAsked || !navigator.storage || !navigator.storage.persist) return;
  persistAsked = true;
  navigator.storage.persist().catch(() => {});
}

/** Stage 1 kept an unfinished recording's id in localStorage. Hand it to the queue once (it finishes the prefix). */
async function migrateLegacyPending() {
  const raw = localStorage.getItem(LEGACY_PENDING_KEY);
  if (!raw) return;
  localStorage.removeItem(LEGACY_PENDING_KEY);
  try {
    const p = JSON.parse(raw);
    if (/^[0-9a-f]{32}$/.test(p.id) && !(await storage.getUpload(p.id))) {
      await storage.putUpload({ id: p.id, mode: "camera", mimeType: "video/webm", title: "", createdAt: p.startedAt || Date.now(), totalChunks: null });
    }
  } catch {
    // unreadable note: the stale sweep on the server finishes it anyway
  }
}

// ------------------------------------------------------------------ gallery uploads

async function uploadFiles(files) {
  askPersist();
  const problems = [];
  for (const file of files) {
    try {
      const rec = await authed("POST", "/api/recordings", { mimeType: file.type || "", fileName: file.name, origin: "file" });
      await queue.startFile(rec.id, file, rec.mimeType, rec.title, FILE_CHUNK_BYTES);
    } catch (e) {
      problems.push(`${file.name}: ${e.code === "INVALID_MIME_TYPE" ? "not a supported photo or video type" : e.message}`);
    }
  }
  $("uploads-notice").textContent = problems.join(" -- ");
  scheduleUploadsRender();
}

for (const input of document.querySelectorAll(".pick-videos, .pick-photos")) {
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    if (files.length > 0) void uploadFiles(files);
  });
}

// ------------------------------------------------------------------ record view

let stream = null;
let facing = "environment";
let recorder = null;
let recordingId = null;
let nextIndex = 0;
let chunkWrites = [];
let timerHandle = null;
let startedAt = 0;
let wakeLock = null;
let stoppedForQuota = false;

function pickMimeType() {
  if (typeof MediaRecorder === "undefined") return null;
  for (const t of MIME_CANDIDATES) if (MediaRecorder.isTypeSupported(t)) return t;
  return null;
}

function setRecordStatus(text) {
  $("record-status").textContent = text;
}

async function renderRecordUpload() {
  if (!recordingId) return;
  const s = (await queue.summary()).find((x) => x.id === recordingId);
  $("upload-status").textContent = s ? `${s.waitingChunks} piece(s) saved on this phone, waiting to upload` : "";
}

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
    if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
  } catch {
    wakeLock = null; // battery saver, or not allowed: recording still works
  }
}

async function startRecording() {
  const mimeType = pickMimeType();
  if (!stream || !mimeType) return;
  askPersist();
  $("rec-start").disabled = true;
  setRecordStatus("Starting...");
  let rec;
  try {
    rec = await authed("POST", "/api/recordings", { mimeType, origin: "camera" });
    await queue.startCamera(rec.id, mimeType);
  } catch (e) {
    setRecordStatus(`Could not start: ${e.message}`);
    $("rec-start").disabled = false;
    return;
  }
  recordingId = rec.id;
  nextIndex = 0;
  chunkWrites = [];
  stoppedForQuota = false;
  recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2500000, audioBitsPerSecond: 128000 });
  recorder.addEventListener("dataavailable", (e) => {
    if (!e.data || e.data.size === 0) return;
    const n = nextIndex++;
    const write = queue.addChunk(rec.id, n, e.data).then(
      (r) => {
        void renderRecordUpload();
        if (r.quota && !stoppedForQuota) {
          stoppedForQuota = true;
          stopRecording();
          setRecordStatus("This phone's storage for the vault is full: recording stopped. Everything recorded so far is kept and uploads now.");
        }
      },
      (err) => setRecordStatus(`Could not save a piece of the recording: ${err.message}`),
    );
    chunkWrites.push(write);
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
    if (!stoppedForQuota) setRecordStatus("Stopping...");
    recorder.stop(); // fires a last dataavailable, then "stop"
  }
}

async function afterStop(id) {
  clearInterval(timerHandle);
  $("rec-indicator").hidden = true;
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
  await Promise.allSettled(chunkWrites); // every chunk is in storage (or memory) before the total is fixed
  const total = nextIndex;
  if (total === 0) {
    await queue.discard(id);
    setRecordStatus("Nothing was recorded.");
  } else {
    await queue.finishCamera(id, total);
    if (!stoppedForQuota) setRecordStatus("Saved. Uploading in the background -- it continues on your next visit if you close this page.");
  }
  recordingId = null;
  $("upload-status").textContent = "";
  resetRecordControls();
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
  // Camera chunks are safe in storage; a running recorder and gallery uploads (which need the file picked again)
  // are worth a warning.
  const fileUploading = [...queue.files.keys()].length > 0;
  if ((recorder && recorder.state !== "inactive") || fileUploading) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// ------------------------------------------------------------------ vault view (videos + photos)

let pollHandle = null;
let filter = "all";
let lastItems = [];

for (const b of document.querySelectorAll("[data-filter]")) {
  b.addEventListener("click", () => {
    filter = b.dataset.filter;
    renderList();
  });
}

async function showVideos() {
  clearTimeout(pollHandle);
  try {
    lastItems = await authed("GET", "/api/recordings");
  } catch (e) {
    $("videos-status").textContent = `Could not load: ${e.message}`;
    return;
  }
  renderList();
  void refreshStorage();
  if (lastItems.some((r) => r.state === "PROCESSING") && currentView() === "videos") {
    pollHandle = setTimeout(() => void showVideos(), 3000);
  }
}

function visibleItems() {
  return lastItems.filter((r) => filter === "all" || r.kind === filter);
}

function renderList() {
  for (const b of document.querySelectorAll("[data-filter]")) b.classList.toggle("active", b.dataset.filter === filter);
  const items = visibleItems();
  $("videos-status").textContent = items.length === 0 ? "Nothing here yet. Record something, or upload from your gallery." : "";
  $("video-list").replaceChildren(
    ...items.map((r) => {
      const thumb = el("div", { class: "thumb" });
      if (r.thumbUrl) thumb.append(el("img", { src: r.thumbUrl, alt: "", loading: "lazy" }));
      else if (r.state === "PROCESSING") {
        thumb.append(el("div", { class: "spinner", "aria-label": "processing" }));
        if (r.progress != null) thumb.append(el("span", { class: "pct", text: `${r.progress}%` }));
      } else thumb.textContent = r.state === "RECORDING" ? "not finished" : r.state.toLowerCase();
      const sub = [fmtDate(r.createdAt)];
      if (r.durationSec != null) sub.push(fmtDuration(r.durationSec));
      const meta = el("div", { class: "meta" }, [el("div", { class: "t", text: titleOf(r) }), el("div", { class: "small", text: sub.join(" -- ") })]);
      if (r.state !== "READY") meta.append(el("span", { class: `badge ${r.state}`, text: r.state.toLowerCase() }));
      const href = r.kind === "photo" && r.state === "READY" ? `#/photo/${r.id}` : `#/watch/${r.id}`;
      return el("li", { class: r.kind }, [el("a", { href }, [thumb, meta])]);
    }),
  );
}

$("refresh").addEventListener("click", () => void showVideos());

// ------------------------------------------------------------------ photo viewer

let viewerIds = [];
let viewerIndex = 0;

async function openViewer(id) {
  if (lastItems.length === 0) await showVideos();
  viewerIds = lastItems.filter((r) => r.kind === "photo" && r.state === "READY" && (filter === "all" || filter === "photo")).map((r) => r.id);
  if (!viewerIds.includes(id)) viewerIds = [id];
  viewerIndex = viewerIds.indexOf(id);
  $("viewer").hidden = false;
  await renderViewer();
}

async function renderViewer() {
  const id = viewerIds[viewerIndex];
  let r = lastItems.find((x) => x.id === id);
  if (!r) {
    try {
      r = await authed("GET", `/api/recordings/${id}`);
    } catch (e) {
      $("viewer-status").textContent = e.message;
      return;
    }
  }
  $("viewer-status").textContent = "";
  $("viewer-img").src = r.displayUrl || "";
  $("viewer-img").alt = titleOf(r);
  $("viewer-title").textContent = titleOf(r);
  $("viewer-count").textContent = `${viewerIndex + 1} / ${viewerIds.length}`;
  $("viewer-download").href = r.downloadUrl || "#";
  $("viewer-prev").disabled = viewerIndex === 0;
  $("viewer-next").disabled = viewerIndex === viewerIds.length - 1;
  $("viewer-rename").onclick = async () => {
    const title = prompt("New title", r.title);
    if (title === null) return;
    try {
      const updated = await authed("PATCH", `/api/recordings/${r.id}`, { title });
      Object.assign(r, updated);
      $("viewer-title").textContent = titleOf(r);
    } catch (e) {
      alert(`Could not rename: ${e.message}`);
    }
  };
  $("viewer-delete").onclick = async () => {
    if (!confirm(`Delete "${titleOf(r)}" for good?`)) return;
    try {
      await authed("DELETE", `/api/recordings/${r.id}`);
      lastItems = lastItems.filter((x) => x.id !== r.id);
      viewerIds.splice(viewerIndex, 1);
      if (viewerIds.length === 0) return closeViewer();
      viewerIndex = Math.min(viewerIndex, viewerIds.length - 1);
      location.replace(`#/photo/${viewerIds[viewerIndex]}`);
    } catch (e) {
      alert(`Could not delete: ${e.message}`);
    }
  };
}

function step(delta) {
  const i = viewerIndex + delta;
  if (i < 0 || i >= viewerIds.length) return;
  location.replace(`#/photo/${viewerIds[i]}`); // replace: the back button closes the viewer instead of paging
}

function closeViewer() {
  $("viewer").hidden = true;
  $("viewer-img").removeAttribute("src");
  if (location.hash.startsWith("#/photo/")) location.hash = "#/videos";
}

$("viewer-prev").addEventListener("click", () => step(-1));
$("viewer-next").addEventListener("click", () => step(1));
$("viewer-close").addEventListener("click", closeViewer);
document.addEventListener("keydown", (e) => {
  if ($("viewer").hidden) return;
  if (e.key === "ArrowLeft") step(-1);
  else if (e.key === "ArrowRight") step(1);
  else if (e.key === "Escape") closeViewer();
});
let touchX = null;
$("viewer").addEventListener("touchstart", (e) => (touchX = e.changedTouches[0].clientX), { passive: true });
$("viewer").addEventListener("touchend", (e) => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  touchX = null;
  if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1); // swipe left = next
});

// ------------------------------------------------------------------ watch view

let hls = null;
let hlsLoading = null;
let watchPoll = null;
let statsTimer = null;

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
  clearInterval(statsTimer);
  if (hls) hls.destroy();
  hls = null;
  const v = $("player");
  v.removeAttribute("src");
  v.load();
  $("quality-row").hidden = true;
  $("player-stats").textContent = "";
}

const levelName = (l) => `${Math.min(l.width, l.height)}p`;

function bufferAhead(video) {
  const t = video.currentTime;
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= t + 0.1 && t <= video.buffered.end(i)) return video.buffered.end(i) - t;
  }
  return 0;
}

/** Quality picker (Auto + each level), "now playing" label and a stats line, for hls.js only. */
function wireQuality(Hls) {
  const select = $("quality");
  const now = () => {
    const lvl = hls.levels[hls.currentLevel];
    $("quality-now").textContent = lvl ? `playing ${levelName(lvl)}${hls.autoLevelEnabled ? " (auto)" : ""}` : "";
  };
  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    select.replaceChildren(
      el("option", { value: "-1", text: "Auto" }),
      ...hls.levels.map((l, i) => el("option", { value: String(i), text: `${levelName(l)} (${Math.round(l.bitrate / 1000)} kbit/s)` })),
    );
    select.value = "-1";
    $("quality-row").hidden = hls.levels.length < 1;
  });
  hls.on(Hls.Events.LEVEL_SWITCHED, now);
  select.onchange = () => {
    hls.currentLevel = Number(select.value); // -1 = automatic (ABR); a number = that level, switched now
    now();
  };
  const video = $("player");
  statsTimer = setInterval(() => {
    if (!hls) return;
    const bw = hls.bandwidthEstimate;
    $("player-stats").textContent = `bandwidth estimate ${Number.isFinite(bw) ? (bw / 1e6).toFixed(2) : "?"} Mbit/s -- buffer ${bufferAhead(video).toFixed(1)} s`;
  }, 1000);
}

async function attachPlayer(url) {
  const video = $("player");
  const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") !== "";
  // iPhone/iPad Safari: no plain MediaSource, native HLS works -> use it (and do not download hls.js at all).
  // Safari picks the quality itself from the master playlist; there is no API for a manual choice.
  if (!window.MediaSource && nativeHls) {
    video.src = url;
    $("player-stats").textContent = "Quality: chosen automatically by Safari.";
    return;
  }
  try {
    const Hls = await loadHlsJs();
    if (Hls && Hls.isSupported()) {
      hls = new Hls({ xhrSetup: (xhr) => (xhr.withCredentials = true) });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (data.fatal) $("watch-status").textContent = `Playback error: ${data.details}`;
      });
      wireQuality(Hls);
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
  if (r.kind === "photo" && r.state === "READY") {
    location.replace(`#/photo/${r.id}`);
    return;
  }
  $("watch-title").textContent = titleOf(r);
  const bits = [fmtDate(r.createdAt)];
  if (r.durationSec != null) bits.push(fmtDuration(r.durationSec));
  if (r.width) bits.push(`${r.width}x${r.height}`);
  if (r.renditions && r.renditions.length > 0) bits.push(r.renditions.map((x) => x.name).join(" / "));
  bits.push(fmtBytes(r.storedBytes ?? r.bytes) + (r.storedBytes != null ? " stored" : " uploaded"));
  $("watch-meta").textContent = bits.join(" -- ");
  $("retry").hidden = r.state !== "FAILED";
  $("player").hidden = r.state !== "READY" || r.kind !== "video";
  if (r.state === "READY") {
    if (r.thumbUrl) $("player").poster = r.thumbUrl;
    await attachPlayer(r.playlistUrl);
  } else if (r.state === "PROCESSING") {
    const pct = r.progress != null ? `${r.progress}%` : "queued";
    $("watch-status").textContent = `Processing on the server: ${pct} (attempt ${Math.max(1, r.attempts)})...`;
    watchPoll = setTimeout(() => currentView() === "watch" && void showWatch(id), 2000);
  } else if (r.state === "FAILED") {
    $("watch-status").textContent = `Processing failed: ${r.error || "unknown error"}`;
  } else {
    $("watch-status").textContent = "Still uploading (or never finished). Waiting uploads are listed at the top.";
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
  return "videos"; // also #/photo/<id>: the viewer sits on top of the vault view
}

function route() {
  const view = currentView();
  for (const v of ["record", "videos", "watch"]) $(`view-${v}`).hidden = v !== view;
  for (const a of document.querySelectorAll("[data-nav]")) a.classList.toggle("active", a.dataset.nav === view);
  if (view !== "watch") stopPlayer();
  if (view !== "record" && !recorder) stopCamera();
  const photo = /^#\/photo\/([0-9a-f]{32})$/.exec(location.hash);
  if (photo) void openViewer(photo[1]);
  else if (!$("viewer").hidden) {
    $("viewer").hidden = true;
    $("viewer-img").removeAttribute("src");
  }
  if (view === "videos" && !photo) void showVideos();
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
  if (!location.hash) location.hash = "#/videos";
  route();
  void refreshStorage();
  await migrateLegacyPending();
  queue.kick(); // resume whatever an earlier visit left in storage
  void renderUploads();
})();
