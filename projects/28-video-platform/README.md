# B16 Video vault (stage 1 of "video-heavy social media")

A private, single-owner video vault. Record on your phone in the browser; the recording uploads in 3-second chunks
WHILE you record; when you press Stop the server stitches the chunks back together, transcodes them with ffmpeg to
720p H.264/AAC HLS with a thumbnail, and you can watch it later from any device. TypeScript + Express, the
filesystem for storage (a crash-safe JSON index), an in-process transcode queue with retries and crash recovery,
plain HTML/JS frontend. The only runtime dependency is Express (plus ffmpeg on the machine).

Status (2026-12-11): **stage 1 complete** -- 182 tests pass (Windows, Node 20, ffmpeg 9), including a real ffmpeg
end-to-end test; mutation check 37 mutants, 36 caught, 1 survivor (fsync, untestable in-process; see "Mutation checks").

```
npm ci
npm run typecheck
npm test            # 182 tests, about 12 s; includes ONE real ffmpeg end-to-end test (skipped without ffmpeg)
npm run build
OWNER_PASSWORD='a long passphrase' COOKIE_SECURE=0 npm start     # http://127.0.0.1:8100 (plain http: local only)
npm run mutate      # the mutation check (about 10 min), see "Mutation checks"
```

On a phone the camera only works over HTTPS (or on localhost), so to try recording from a phone you need the deployed
version behind Caddy (below), or a tunnel.

## How it works

```
 phone browser                                  server (Express, one process)                     disk (DATA_DIR)
 -------------                                  -----------------------------                     ---------------
 getUserMedia -> MediaRecorder.start(3000)
   every 3 s: Blob #n  --> upload queue
                           (in order, retry
                            + backoff, kept in   PUT /api/recordings/:id/chunks/:n  -------->  recordings/<id>/chunks/000123.part
                            memory until 2xx)      same bytes again -> 200 duplicate             (temp + fsync + rename, then
                                                   other bytes      -> 409 conflict               recordings.json updated)
 Stop -> wait for queue -> POST /finish {totalChunks}
                                                 all of 0..total-1 present? -> PROCESSING
                                                 transcode queue (1 at a time)
                                                   concat chunks in order  -------------------->  source.webm|mp4
                                                   ffmpeg -> 720p H.264/AAC HLS  -------------->  hls.tmp/ (never served)
                                                   ffprobe size, ffmpeg thumbnail
                                                   validate, rename hls.tmp -> hls, READY  ---->  hls/index.m3u8, seg_00000.ts ...
                                                   delete chunks (and source)                     thumb.jpg
 "My videos"  <-- GET /api/recordings
 player (hls.js, or native HLS on iPhone)
              <-- GET /media/:id/index.m3u8 | seg_NNNNN.ts | thumb.jpg   (session cookie, Range -> 206)
```

States: `RECORDING -> PROCESSING -> READY`, or `PROCESSING -> FAILED` after 3 attempts (`POST /retry` starts over).
The design decisions and their alternatives are in [PLAN.md](PLAN.md).

Things that are easy to get wrong and how this handles them:

- **Chunks are not videos.** MediaRecorder timeslices are byte ranges of ONE stream; only chunk 0 has the header.
  The server only ever concatenates them in numeric order (tested with out-of-order uploads and real ffmpeg).
- **Retries.** Re-sending a chunk is safe (byte-compared, 200 duplicate); a different payload for the same number is
  a 409, never a silent overwrite. Concurrent uploads of the same chunk are serialised per recording.
- **Crashes.** The index is replaced atomically (temp + fsync + rename + dir fsync). A recording caught mid-transcode
  is re-queued at startup; one that already used all its attempts is FAILED, so a video that crashes the server
  cannot crash-loop it. RECORDING ones stay resumable. Orphan directories from a half-done delete are removed. A
  missing or corrupt index stops the server instead of starting empty (which would treat every recording as an
  orphan).
- **Delete during a transcode.** Taken out of the index first, then the job is aborted and awaited (ffmpeg has
  exited), then the directory is removed; the job's final step re-checks under the same per-recording mutex. Nothing
  can recreate the directory afterwards.
- **Half-finished output.** ffmpeg writes into `hls.tmp/`; the playlist is validated (finished VOD, only local
  `seg_NNNNN.ts` names) before the rename to `hls/`; media is served only for READY recordings.
- **Path traversal.** Ids must match `^[0-9a-f]{32}$`, media file names must be exactly `index.m3u8`,
  `seg_NNNNN.ts` or `thumb.jpg`; everything else is 404 (tested with 20+ encoded and raw traversal probes).
- **Disk.** Refuses a chunk with `507` when free space would drop below `MIN_FREE_MB`; caps per chunk (8 MB) and per
  recording (2 GB); after READY only the HLS output and the thumbnail stay.

## HTTP API

All JSON. Every request that is not GET/HEAD needs the header `X-Requested-With: vault` (CSRF, see below).

| Method and path | Body | Success |
|---|---|---|
| `GET /healthz` (no auth) | | 200 `ok` |
| `POST /api/login` (no auth) | `{ password }` | 204 + `Set-Cookie: vault_session=...; HttpOnly; SameSite=Strict; Secure` |
| `POST /api/logout` | | 204, cookie cleared |
| `GET /api/session` | | 200 `{ ok: true }` |
| `POST /api/recordings` | `{ mimeType, title? }` | 201 RecordingView |
| `GET /api/recordings` | | 200 RecordingView[], newest first |
| `GET /api/recordings/:id` | | 200 RecordingView |
| `PATCH /api/recordings/:id` | `{ title }` | 200 RecordingView |
| `DELETE /api/recordings/:id` | | 204 once every file is gone |
| `PUT /api/recordings/:id/chunks/:n` | raw bytes (any Content-Type), at most `MAX_CHUNK_MB` | 201 `{ duplicate: false, chunksReceived, bytes }` / 200 duplicate |
| `GET /api/recordings/:id/upload-status` | | 200 `{ id, state, received: number[], bytes }` |
| `POST /api/recordings/:id/finish` | `{ totalChunks, truncate? }` | 202 RecordingView |
| `POST /api/recordings/:id/retry` | | 202 RecordingView (FAILED only) |
| `GET /media/:id/index.m3u8` / `seg_NNNNN.ts` / `thumb.jpg` | | 200 / 206 with Range; `application/vnd.apple.mpegurl`, `video/mp2t`, `image/jpeg`; `Cache-Control: private, max-age=86400` |

RecordingView: `id, title, mimeType, state, createdAt, updatedAt, chunksReceived (count), totalChunks, bytes,
durationSec, width, height, error, attempts, playlistUrl, thumbUrl` (the URLs only when READY).

Errors are `{ "error": { "code", "message", "chunks"?, "retryAfterSec"? } }`:

| Status | Codes |
|---|---|
| 400 | `INVALID_REQUEST`, `INVALID_MIME_TYPE`, `EMPTY_CHUNK`, `INVALID_JSON` |
| 401 | `UNAUTHORIZED`, `LOGIN_FAILED` |
| 403 | `CSRF_REJECTED` |
| 404 | `UNKNOWN_RECORDING` (also a malformed id), `NOT_FOUND` |
| 409 | `NOT_RECORDING`, `CHUNK_CONFLICT`, `MISSING_CHUNKS` (+ `chunks`), `CHUNKS_BEYOND_TOTAL` (+ `chunks`), `ALREADY_FINISHED`, `NOT_FAILED` |
| 413 | `TOO_MANY_CHUNKS`, `RECORDING_TOO_LARGE`, `BODY_TOO_LARGE` |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 416 | `RANGE_NOT_SATISFIABLE` |
| 429 | `LOGIN_LOCKED` (+ `retryAfterSec` and a `Retry-After` header) |
| 507 | `INSUFFICIENT_STORAGE` |
| 500 | `INTERNAL` -- only for something unexpected (logged, never leaked); no expected outcome maps to 500 |

## Security model

- **One owner.** Password from `OWNER_PASSWORD_HASH` (scrypt, format `scrypt:N:r:p:salt:key`, made by
  `npm run hash-password`) or `OWNER_PASSWORD` (12+ characters, hashed in memory at startup). Always compared as
  scrypt output with `timingSafeEqual`.
- **Lockout** per server: 5 wrong passwords -> every login refused for 15 min (even the right password), doubling
  for each further lock up to 24 h; a success resets. Counted before the slow scrypt check, so parallel guesses
  cannot all slip through. Someone who knows the URL can keep you from logging in anew, but cannot get in; a
  logged-in browser keeps working.
- **Sessions** in memory: 256-bit random token, only its SHA-256 stored, 30 days absolute, at most 20. A restart logs
  you out (fine for one user).
- **Cookie** `HttpOnly; SameSite=Strict; Secure` (`COOKIE_SECURE=0` drops Secure for plain-http local testing only).
- **CSRF**: SameSite=Strict AND a required `X-Requested-With: vault` header on every state change (a cross-site page
  cannot send a custom header without a CORS preflight, which this server never approves).
- **Headers**: a strict CSP (scripts only from self and cdn.jsdelivr.net, no inline script, `frame-ancestors 'none'`),
  `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` allowing only camera and
  microphone for this origin. hls.js is loaded with an SRI hash. `/api` responses are `no-store`, media `private`.
- **No shell anywhere**: ffmpeg/ffprobe run via `spawn` with argument arrays.

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `OWNER_PASSWORD_HASH` | -- | `scrypt:N:r:p:salt:key` from `npm run hash-password` (preferred) |
| `OWNER_PASSWORD` | -- | plain password, 12+ characters (used only if no hash is set) |
| `HOST` / `PORT` | `127.0.0.1` / `8100` | listen address (the Docker image sets `HOST=0.0.0.0`) |
| `DATA_DIR` | `./data` | index + recordings |
| `COOKIE_SECURE` | `1` | `0` only for plain-http local testing |
| `TRUST_PROXY` | `false` | Express trust proxy (`uniquelocal` behind Caddy -> Docker; only affects `req.ip`/`req.secure`, nothing security-relevant here) |
| `SESSION_TTL_HOURS` | `720` | session lifetime |
| `LOGIN_MAX_FAILURES` / `LOGIN_LOCK_MINUTES` | `5` / `15` | lockout |
| `MAX_CHUNK_MB` | `8` | per chunk (keep Caddy's `max_size` above it) |
| `MAX_CHUNKS` | `20000` | per recording (about 16 h at 3 s) |
| `MAX_RECORDING_MB` | `2048` | per recording |
| `MIN_FREE_MB` | `1024` | refuse chunks (507) below this much free disk |
| `KEEP_SOURCE` | `0` | `1` keeps the concatenated original next to the HLS output |
| `TRANSCODE_CONCURRENCY` | `1` | ffmpeg jobs at once |
| `TRANSCODE_RETRIES` | `2` | retries after the first attempt (30 s apart) |
| `TRANSCODE_TIMEOUT_MINUTES` | `180` | kill a stuck ffmpeg |
| `STALE_RECORDING_HOURS` | `24` | a RECORDING without a new chunk this long is finished (contiguous prefix) or deleted |
| `SWEEP_INTERVAL_MINUTES` | `15` | how often that check runs |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | binaries |

## Deploy (Docker behind Caddy)

On the server (Ubuntu ARM64; Docker and Caddy already installed):

```
cd video-vault                       # this directory
mkdir -p data && sudo chown 1000:1000 data       # the container runs as uid 1000
printf '%s' 'your long passphrase' | npm run -s hash-password    # or build it elsewhere and paste the line
cp .env.example .env && nano .env    # paste the hash into OWNER_PASSWORD_HASH, keep COOKIE_SECURE=1
docker compose up -d --build
docker compose ps                     # "healthy" after ~20 s
docker compose logs -f
```

The container listens on `127.0.0.1:8100` of the host only. Caddy site block (placeholder domain):

```
video.example.duckdns.org {
	request_body {
		max_size 10MB
	}
	reverse_proxy 127.0.0.1:8100 {
		# a chunk upload on a slow phone network can take a while
		transport http {
			read_timeout 5m
			write_timeout 5m
		}
	}
}
```

`max_size` must stay above `MAX_CHUNK_MB` (8 MB). Caddy does not send HSTS by default; add
`header Strict-Transport-Security "max-age=31536000"` inside the block if you want it.

Data and backups: everything is in `./data` (`recordings.json` + `recordings/`). Back up both together (stop the
container, or copy the index first then the directories). Upgrades: `docker compose up -d --build`; a transcode in
progress is aborted on stop and re-queued on start, without using up an attempt.

## Stage 1 limits (honest list)

- **Single user**, no sharing.
- **Sessions in memory**: a restart means logging in again.
- **One quality**, 720p (short side), H.264/AAC; no adaptive bitrate (stage 2).
- **Not live**: you can watch only after processing finishes (stage 3).
- **Upload resumes only while the tab is open.** Chunks waiting for the network live in page memory. If the tab or
  the phone dies, whatever reached the server can be finished from the "unfinished recording" banner (or by the
  24 h sweep) -- the rest is lost. Stage 2 persists chunks in IndexedDB.
- **Background tabs**: phones pause the camera when the screen locks or the tab is hidden; the page holds a Screen
  Wake Lock while recording, but switching apps stops the recording.
- **Global login lockout** (see Security model).
- **Transcoding is in-process**, one at a time; a big backlog just waits.
- **iPhone playback uses Safari's native HLS** with the session cookie on same-origin requests. If a future iOS
  version stops sending SameSite=Strict cookies on media requests, playback there would 401; the fallback is hls.js
  (ManagedMediaSource) or signed media URLs (stage 4).

## Tests

182 tests in 8 files (vitest). Most use a scriptable fake Transcoder (`test/helpers.ts`: "ok", "fail", or "block"
until released -- a blocked job that gets aborted writes one more file 30 ms later, like a killed ffmpeg flushing,
which is exactly what a delete must wait for) and a ManualClock for the clock AND the timers (retry delays, sweep
interval, lockout, session expiry: no real sleeps).

| File | What |
|---|---|
| `store.test.ts` | atomic write leaves no temp file, reload after restart, a failed write leaves memory unchanged, corrupt / invalid / traversal-id indexes refuse to load |
| `queue.test.ts` | FIFO, concurrency 1 and 2, dedupe, failing jobs, cancel pending, cancel running waits for the handler, stop |
| `vault-chunks.test.ts` | mime families, titles, ids; chunk idempotency / conflict / concurrent same chunk; caps (chunk, recording, max chunks); 507 on low disk; NOT_RECORDING; crash-leftover chunk file; finish (missing incl. chunk 0, beyond, truncate, idempotent, numeric concat order) |
| `vault-jobs.test.ts` | READY layout and cleanup, keepSource, hls.tmp only, retries with delay, FAILED after max attempts, retry(), concurrency; delete (plain, READY, during a transcode, queued, during a retry wait, racing the final step); stale sweep; startup recovery (PROCESSING re-queued, attempts exhausted, clean shutdown keeps the attempt, RECORDING resumable, orphans, trash, temp files, post-READY cleanup, missing index refuses to start) |
| `auth.test.ts` | hash format and parsing, lockout with a fake clock, doubling, reset on success, parallel guesses counted before the await, session expiry / cap / logout |
| `http.test.ts` | real server on an ephemeral port + fetch: headers, healthz, auth on /api and /media, cookie flags, CSRF on every state change, login lockout over HTTP, full flow, error mapping (400/404/409/413/415/507/500), media types, Range 206 and 416, 20+ traversal probes sent byte for byte with node:http, delete during a transcode over HTTP |
| `config.test.ts` | env parsing and defaults |
| `ffmpeg.test.ts` | playlist validation, the process runner (exit code, timeout kill, abort kill, missing binary), ffmpeg arguments, and the real end to end test below |

**Real ffmpeg end to end** (skipped cleanly if `ffmpeg`/`ffprobe` are not on PATH): ffmpeg generates three clips --
WebM VP8/Opus 640x360 6 s (Android Chrome style), fragmented MP4 H.264/AAC 6 s with a 90-degree rotation tag (iPhone
Safari style; with ffmpeg older than 6 it falls back to no tag), and a 1 s 1080p WebM with no audio track. Each is
split into 7 byte chunks, uploaded through the real HTTP API out of order with one duplicate, finished, transcoded by
the real `FfmpegTranscoder`, and checked: READY, durationSec within 0.5 s, output size (640x360, 360x640 upright,
1280x720 scaled down), a valid finished VOD playlist whose segments exist, a JPEG thumbnail, chunks and source gone,
and the playlist plus a 206 range of the first segment (MPEG-TS sync byte) fetched back through /media. About 5 s.

Flakiness: the full suite was run 10 times in a row after the last test fix, 10/10 green, plus more runs after
the final changes. Two problems found while doing this were fixed: the fake transcoder's abort listener stayed
armed after its gate was released (a test-only bug that leaked temp directories), and the e2e test checked the
directory before the post-READY cleanup had run (READY is stored before the cleanup on purpose; the test now waits
for the job to end).

## Mutation checks

`npm run mutate` (`scripts/mutate.mjs`): 37 deliberate one-snippet bugs in `src/`, one at a time. The script hashes
`src/` first, runs the UNMUTATED suite and stops if it fails (a broken baseline would make every mutant look
caught), checks each snippet occurs exactly once (else NOT_APPLIED), runs the full suite (`--bail=1`) per mutant,
restores the file byte for byte in a `finally`, and compares the `src/` hash at the end. `--check` only verifies
the snippets; `--only=V1,A3` runs a subset.

**First run: 33 caught, 4 survived.**

- **V5 -- real gap, closed.** Finish without requiring chunk 0. The MISSING_CHUNKS tests only ever had gaps in the
  middle. New test: chunks 1 and 2 present, finish(3) -> MISSING_CHUNKS [0].
- **V17 -- real gap, closed.** The mime regex without its `^` anchor accepted `x-video/webm`. New cases in the
  mime test.
- **A5 -- real gap, closed.** A correct login no longer reset the failure count. The existing "4 wrong then right"
  test passed anyway because the 5th attempt (the right one) went through the lock branch, which also zeroes the
  count. New test: 3 wrong, right, 2 wrong, right must still succeed.
- **S1 -- survivor, accepted (not equivalent, untestable in-process).** Dropping the fsync of the index temp file
  before the rename changes nothing a test in the same process can see: the data is in the page cache either way.
  It only matters on power loss (the rename could reach disk before the data, leaving an empty index). Testing it
  would need fault injection at the filesystem level or a VM power cut. Kept as a documented survivor.

**Final run (baseline passes first; all 37 against the final suite): 36 caught, 1 survivor (S1, as argued), 0 not
applied; `src/` restored exactly (sha256 checked).**

| Id | Break | Result |
|---|---|---|
| V1 | same-size different bytes treated as a duplicate | caught |
| V2 | chunks accepted after finish | caught |
| V3 | size cap off by one (exactly at the cap refused) | caught |
| V4 | free-space check ignores the incoming chunk | caught |
| V5 | finish without chunk 0 | caught (closed) |
| V6 | chunks beyond the total dropped without truncate | caught |
| V7 | finish not idempotent | caught |
| V8 | chunks concatenated in reverse | caught |
| V9 | one retry too many | caught |
| V10 | PROCESSING not re-queued at startup | caught |
| V11 | clean shutdown uses up an attempt | caught |
| V12 | keepSource inverted | caught |
| V13 | delete does not wait for the running transcode | caught |
| V14 | stale boundary off by one | caught |
| V15 | sweep counts all chunks, not the contiguous prefix | caught |
| V16 | media served before READY | caught |
| V17 | mime regex not anchored | caught (closed) |
| V18 | starts without an index although recordings exist | caught |
| A1 | lockout never enforced | caught |
| A2 | failure counted after the await (check-await-act) | caught |
| A3 | no backoff growth | caught |
| A4 | session valid at exactly its expiry | caught |
| A5 | correct login does not reset the failure count | caught (closed) |
| H1 | any X-Requested-With value passes CSRF | caught |
| H2 | cookie never Secure | caught |
| H3 | cookie SameSite=Lax | caught |
| H4 | media served without a session | caught |
| H5 | media `Cache-Control: public` | caught |
| T1 | segment-name regex loosened | caught |
| T2 | unfinished playlist accepted | caught |
| F1 | scales to 1440 instead of 720 | caught |
| F2 | thumbnail at 1 s even for a 1 s clip | caught (by the real ffmpeg test only) |
| F3 | audio track required | caught |
| S1 | index temp file not fsynced | survived (untestable in-process, see above) |
| S2 | memory updated before the index write | caught |
| Q1 | one job more than the concurrency | caught |
| Q2 | cancel resolves before the job settled | caught |
