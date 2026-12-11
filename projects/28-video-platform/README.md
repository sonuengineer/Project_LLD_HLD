# B16 Video vault (stage 2 of "video-heavy social media")

A private, single-owner video and photo vault. Record on your phone in the browser (the recording uploads in
3-second chunks WHILE you record), or upload videos and photos from the phone's gallery. Every chunk is kept in
IndexedDB until the server confirmed it, so a closed tab, a dead battery or a lost network loses nothing. The server
stitches the chunks together and transcodes videos with ffmpeg to an adaptive HLS ladder (360p / 720p / 1080p,
never upscaled) and photos to a stripped display copy and a thumbnail; you watch and browse later from any device.
TypeScript + Express, the filesystem for storage (a crash-safe JSON index), an in-process job queue with progress,
timeouts, retries and crash recovery, plain HTML/JS frontend (ES modules, no build step). The only runtime
dependency is Express (plus ffmpeg and, for HEIC photos, heif-convert on the machine).

Status (2026-12-11): **stage 2 complete** -- 418 tests pass, 1 skipped (HEIC, needs heif-convert); 10/10 repeated runs green (Windows, Node 20, ffmpeg 9 locally; the production image
uses Debian bookworm's ffmpeg 5.1, see "ffmpeg 5.1"), including real-ffmpeg end-to-end tests; mutation check
76 mutants (37 stage 1 + 39 stage 2), 74 caught, 1 equivalent (PH4) and 1 accepted survivor (S1) (see "Mutation checks").

```
npm ci
npm run typecheck
npm test            # about 35-60 s; the real ffmpeg tests skip cleanly without ffmpeg (HEIC without heif-convert)
npm run build
OWNER_PASSWORD='a long passphrase' COOKIE_SECURE=0 npm start     # http://127.0.0.1:8100 (plain http: local only)
npm run mutate      # the mutation check (about 45-60 min), see "Mutation checks"
npm run bench -- 20 --cores=2   # split vs per-rendition encode timing (after npm run build)
```

On a phone the camera only works over HTTPS (or on localhost), so to try recording from a phone you need the deployed
version behind Caddy (below), or a tunnel. Gallery uploads work over plain http too.

## How it works

```
 phone browser                                  server (Express, one process)                     disk (DATA_DIR)
 -------------                                  -----------------------------                     ---------------
 getUserMedia -> MediaRecorder.start(3000)
   every 3 s: Blob #n -> IndexedDB (FIRST)
 or gallery File -> 4 MB slices (metadata only
   in IndexedDB: name, size, lastModified,
   SHA-256 of slice 0)
                     upload queue (one at a time,
                     retry + backoff, wakes on       PUT /api/recordings/:id/chunks/:n  -------->  recordings/<id>/chunks/000123.part
                     online / visibilitychange)        same bytes again -> 200 duplicate
                     deletes the local copy ONLY       other bytes      -> 409 conflict
                     after the 2xx
 Stop / last slice -> POST /finish {totalChunks}
                                                 all of 0..total-1 present? -> PROCESSING
                                                 job queue (1 at a time, nice 10, 2 threads)
                                                   concat chunks in order  -------------------->  source.<ext>
                                                   ffprobe guard (size, duration <= 60 min)
                                                   video: ONE ffmpeg, split -> 3 x264 HLS -->  hls.tmp/ (never served)
                                                   photo: orient, scale, strip EXIF --------->  photo.tmp/
                                                   measure, write master, validate, rename ->  hls/master.m3u8 ... | display.jpg
                                                   READY, delete chunks (+ video source)          thumb.jpg (+ photo original)
 library (All / Videos / Photos)  <-- GET /api/recordings     (progress % while PROCESSING)
 player: hls.js + quality picker, or Safari native HLS
              <-- GET /media/:id/master.m3u8, /media/:id/<h>p/index.m3u8 | seg_NNNNN.ts, thumb.jpg, display.jpg
 photo viewer: <-- GET /download/:id  (the original, as an attachment)
```

### ABR ladder and layout

```
 source 1920x1080 (or 1080x1920 portrait: the SHORT side decides)
        |
   decode once ---- split=3 ----+------------------+------------------+
                                |                  |                  |
                        scale short=360     scale short=720    scale short=1080
                        x264 crf23 cap 800k  cap 2500k          cap 5000k     (-maxrate, -bufsize 2x)
                        AAC 96k              AAC 128k           AAC 128k
                        keyframe every 4 s by TIME (-force_key_frames expr:gte(t,n_forced*4), -sc_threshold 0)
                                |                  |                  |
 hls/master.m3u8  -->   hls/360p/index.m3u8  hls/720p/index.m3u8  hls/1080p/index.m3u8
                        seg_00000.ts ...     seg_00000.ts ...     seg_00000.ts ...
```

- **Rule (ladder.ts):** keep every rung whose height is at most the source's short side (never upscale). If the
  source sits between two rungs, add a "native" rung at the source's own short side (rounded to even) when it is at
  least 20% above the highest kept rung; its bitrate is the next rung's scaled by the pixel ratio. A source below
  the lowest rung gets one native rung. So 1080p -> 360/720/1080, 640x360 -> 360 only, 900p -> 360/720/900,
  780p -> 360/720 (780 is less than 20% above 720), 240p -> 240 only.
- **Aligned keyframes:** every rendition gets a keyframe at exactly 0, 4, 8, ... s of the same timestamps (scene-cut
  keyframes off), so segment N of every rendition covers the same time and the player can switch at any boundary.
  The e2e test reads the keyframe times of every rendition with ffprobe and compares them.
- **Master numbers are measured, not guessed:** after the encode, each variant playlist is parsed; BANDWIDTH is the
  highest bits/second of any segment at least half the target length (a 0.1 s tail segment would otherwise claim an
  absurd peak), never below AVERAGE-BANDWIDTH (total bits / total seconds). RESOLUTION comes from ffprobe of the
  first segment, CODECS from the real profile/level (`avc1.6400xx,mp4a.40.2`). A strict parser re-reads the written
  master in the tests.
- **One process with split vs one per rendition** (measured with `npm run bench`, 1080p30 VP8/Opus phone-like
  source, ffmpeg pinned to 2 cores of a Windows x86 box, `-threads 2`):

  | Source | split (one ffmpeg) | one ffmpeg per rendition |
  |---|---|---|
  | 20 s 1080p | 32.2 / 33.8 / 40.2 s | 35.7 / 54.7 / 38.3 s |
  | 60 s 1080p | 116.0 s (1.93x real time) | 113.2 s (1.89x real time) |

  Close and noisy; split was never clearly worse, decodes once, and gives one job, one progress bar and one
  timeout, so it stays. Expect the 2-core ARM box to be slower than this x86 box: plan on roughly 2-4x real time
  for a 1080p source, which is why `MAX_DURATION_MIN` defaults to 60 and the timeout scales with the duration.
- **Not "fast first":** all rungs finish together (one process), and the master is written once at the end. See
  PLAN.md for why 360p-first was rejected.

### ffmpeg 5.1 (production) vs ffmpeg 9 (local)

The Docker image uses Debian bookworm's ffmpeg **5.1**; development here ran ffmpeg 9. Only options that exist in
5.1 are used: `-filter_complex` + `split`, `scale` with expressions, `-crf -maxrate -bufsize -profile:v high`,
`-sc_threshold`, `-force_key_frames expr:`, `-hls_time -hls_playlist_type vod -hls_segment_filename`,
`-progress pipe:1 -nostats`, `-filter_complex_threads`, `-noautorotate`, `-map_metadata -1`, `transpose`,
`hflip/vflip`, `overlay`. Two 5.1 behaviours the code relies on knowingly:

- ffmpeg 5.1 auto-rotates video by the display-matrix tag (iPhone .mov), also through `-filter_complex`, so rotated
  phone videos come out upright; the e2e test covers it.
- ffmpeg 5.1 does NOT apply a JPEG's EXIF orientation and cannot decode HEIC. So the orientation is read in
  TypeScript (photo.ts, bounds-checked) and applied with explicit `transpose`/`flip` under `-noautorotate`, and
  HEIC/HEIF goes through `heif-convert` (Debian `libheif-examples`, in the Dockerfile) first.

**What was verified where:** everything above ran with real ffmpeg 9 on Windows. Not run here: ffmpeg 5.1 itself,
the arm64 image, heif-convert (not installed locally: the HEIC test skips), real phones, Safari. The first deploy
should run one recording, one gallery video and one HEIC photo end to end.

### HEVC, 10-bit and HDR

Gallery videos can be HEVC, 10-bit or HDR (recent iPhones). Every rendition is encoded as **8-bit H.264 High,
yuv420p** (`format=yuv420p` in the graph, `-pix_fmt yuv420p`), which every browser can play. HDR is **not
tone-mapped** (a zscale + tonemap chain would add a lot of CPU on 2 cores, and it was not verified on ffmpeg 5.1):
an HDR video plays, but looks flatter / washed out compared with the phone. The e2e test uploads a 10-bit HEVC .mov as File slices and checks the
output is 8-bit H.264 yuv420p.

### Photos

- Accepted: JPEG, PNG, WebP, HEIC, HEIF, GIF (first frame). Limits: 16384 px per side, 64 megapixels
  (`MAX_PHOTO_MEGAPIXELS`).
- `display.jpg`: the long edge at most 2048 px, JPEG quality ~82 (`-q:v 3`), EXIF orientation applied, transparency
  flattened onto white. `thumb.jpg`: at most 400 px, made from the display copy. Neither carries EXIF or GPS
  (`-map_metadata -1`, and the job checks the output has no EXIF block before marking it READY).
- The original is kept as uploaded (EXIF/GPS included -- it is your file) and served ONLY by `GET /download/:id` with
  `Content-Disposition: attachment` and `application/octet-stream`, never through `/media`.
- Tool choice: ffmpeg (already in the image) + `heif-convert` from apt. `sharp` was rejected: a native npm module,
  and its prebuilt libvips does not decode HEVC-based HEIC (iPhone photos) anyway.

### Uploads that survive a closed tab

- One IndexedDB database `vault-uploads` with two stores: `uploads` (one metadata record per upload) and `chunks`
  (key `[id, n]`, the Blob). A camera chunk is written there BEFORE the upload tries it and deleted only AFTER the
  server's 201/200. On the next visit a banner says "N videos waiting" with Resume; the queue also resumes on its
  own on `online` and when the page becomes visible again. `navigator.storage.persist()` is requested so the
  browser does not evict it.
- Storage full (`QuotaExceededError`): the chunk stays in page memory, recording stops with a clear message, and
  what was recorded still uploads.
- Gallery files are NOT copied into IndexedDB (a 2 GB video would not fit): only metadata is stored. After a reload
  the banner says "Upload of <name> paused at N% -- pick the same file again to continue"; the picked file must
  match name, size, lastModified and the SHA-256 of its first 4 MB slice, then only the missing slices are sent.
- Stage-1 recordings left in localStorage are moved into the new queue once and finished from what the server has.
- `public/upload-queue.js` is an ES module with injectable storage, fetch, clock and hash, tested in Node with an
  in-memory storage and a fake server; the real IndexedDB adapter was checked once in headless Edge.

### Job hardening

- **Progress:** ffmpeg `-progress pipe:1` -> `out_time_us` / duration -> `progress` (0..100) in
  `GET /api/recordings/:id` while PROCESSING (monotonic, 99 until ffmpeg says `progress=end`).
- **ffprobe guard first:** no video stream, no size, a side over `MAX_SOURCE_SIDE` (4096) or under 64, no duration, or
  longer than `MAX_DURATION_MIN` (60) -> FAILED at once with a clear message (e.g. "the video is 61.5 min long; this
  server accepts at most 60 min (MAX_DURATION_MIN)"), no retries. MediaRecorder WebM has no duration in its header;
  then the packets are scanned (streamed, not buffered).
- **Timeout scales with the duration:** `clamp(duration x 8, 10 min, 180 min)` (`TRANSCODE_TIMEOUT_FACTOR`,
  `TRANSCODE_TIMEOUT_MIN_MINUTES`, `TRANSCODE_TIMEOUT_MINUTES`).
- **CPU:** ffmpeg runs under `nice -n 10` (Linux, checked at startup) with `-threads 2` for decoder, filters and each
  encoder, so the web server stays responsive on 2 cores.
- **Storage:** `GET /api/storage` -> used bytes (READY: measured on disk; otherwise uploaded bytes), free and total
  disk, count; shown in the header of the web app.

## HTTP API

All JSON. Every request that is not GET/HEAD needs the header `X-Requested-With: vault` (CSRF, see below).

| Method and path | Body | Success |
|---|---|---|
| `GET /healthz` (no auth) | | 200 `ok` |
| `POST /api/login` (no auth) | `{ password }` | 204 + `Set-Cookie: vault_session=...; HttpOnly; SameSite=Strict; Secure` |
| `POST /api/logout` | | 204, cookie cleared |
| `GET /api/session` | | 200 `{ ok: true }` |
| `GET /api/storage` | | 200 `{ usedBytes, freeBytes, totalBytes, recordings, minFreeBytes }` |
| `POST /api/recordings` | `{ mimeType, title?, fileName?, origin? }` | 201 RecordingView |
| `GET /api/recordings` | | 200 RecordingView[], newest first |
| `GET /api/recordings/:id` | | 200 RecordingView (with `progress` while PROCESSING) |
| `PATCH /api/recordings/:id` | `{ title }` | 200 RecordingView |
| `DELETE /api/recordings/:id` | | 204 once every file is gone |
| `PUT /api/recordings/:id/chunks/:n` | raw bytes (any Content-Type), at most `MAX_CHUNK_MB` | 201 `{ duplicate: false, chunksReceived, bytes }` / 200 duplicate |
| `GET /api/recordings/:id/upload-status` | | 200 `{ id, state, received: number[], bytes }` |
| `POST /api/recordings/:id/finish` | `{ totalChunks, truncate? }` | 202 RecordingView |
| `POST /api/recordings/:id/retry` | | 202 RecordingView (FAILED only) |
| `GET /media/:id/master.m3u8`, `/media/:id/<h>p/index.m3u8`, `/media/:id/<h>p/seg_NNNNN.ts` | | ABR video (stage-2 layout) |
| `GET /media/:id/index.m3u8`, `/media/:id/seg_NNNNN.ts` | | single-rendition video (stage-1 layout, still served) |
| `GET /media/:id/thumb.jpg`, `/media/:id/display.jpg` | | thumbnail; a photo's display copy |
| `GET /download/:id` | | a READY photo's original: `application/octet-stream`, `Content-Disposition: attachment` |

All media: 200 / 206 with Range, `Cache-Control: private, max-age=86400`. The media allow-list is per record:
`<h>p` must match `^[1-9]\d{1,3}p$` AND be one of the record's renditions; a stage-1 record serves only its flat
files, a stage-2 one only `master.m3u8` at the top; a photo only `thumb.jpg` and `display.jpg`.

`mimeType` may be `video/webm|mp4|quicktime|3gpp|x-matroska` (with codec parameters) or
`image/jpeg|png|webp|heic|heif|gif`. An EMPTY `mimeType` (Android often sends none for .mkv / .3gp) falls back to
the extension of `fileName`: `.mp4 .m4v .mov .webm .3gp .mkv .jpg .jpeg .png .webp .heic .heif .gif`. Without a
title, a gallery file is named after the file name without its extension.

RecordingView: `id, kind (video|photo), origin (camera|file), title, mimeType, state, createdAt, updatedAt,
chunksReceived (count), totalChunks, bytes, durationSec, width, height, error, attempts, progress, hlsLayout
(single|abr|null), renditions [{ name, width, height, bandwidth, averageBandwidth, codecs }], storedBytes,
playlistUrl, thumbUrl, displayUrl, downloadUrl` (the URLs only when READY; `playlistUrl` is the master for ABR).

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

A source the guard refuses (too long, too big, no video) is not an HTTP error: the finish is accepted (202) and the
record goes to FAILED with the reason in `error`, without retries.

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
- **No shell anywhere**: ffmpeg/ffprobe/heif-convert/nice run via `spawn` with argument arrays.
- **Uploaded bytes are untrusted**: the type is checked by allow-list (MIME or extension), ffprobe must find a real
  video/image within the limits before any encode, the EXIF parser bounds-checks every offset, derived photo copies
  carry no EXIF/GPS, and an original is only ever sent as an `application/octet-stream` attachment (an SVG or HTML
  disguised as a photo can never render on this origin).
- **Media allow-list per record** (see the API section): no free-form path ever reaches the filesystem.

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
| `MAX_CHUNK_MB` | `8` | per chunk (gallery slices are 4 MB; keep Caddy's `max_size` above it) |
| `MAX_CHUNKS` | `20000` | per recording (about 16 h at 3 s) |
| `MAX_RECORDING_MB` | `2048` | per recording / upload |
| `MIN_FREE_MB` | `1024` | refuse chunks (507) below this much free disk |
| `KEEP_SOURCE` | `0` | `1` keeps a video's concatenated original next to the HLS output (photos always keep theirs) |
| `RENDITIONS` | `360:800,720:2500,1080:5000` | ladder, `height:videoKbps` (even heights 144..2160, rising bitrate) |
| `TRANSCODE_CONCURRENCY` | `1` | jobs at once |
| `TRANSCODE_RETRIES` | `2` | retries after the first attempt (30 s apart; not for a refused source) |
| `TRANSCODE_THREADS` | `2` | ffmpeg threads for decode, filters and each encoder |
| `TRANSCODE_NICE` | `10` | nice level of ffmpeg on Linux (0 = off) |
| `TRANSCODE_TIMEOUT_FACTOR` | `8` | timeout = duration x this ... |
| `TRANSCODE_TIMEOUT_MIN_MINUTES` | `10` | ... at least this ... |
| `TRANSCODE_TIMEOUT_MINUTES` | `180` | ... at most this (stage 1's fixed timeout is now the cap) |
| `MAX_SOURCE_SIDE` | `4096` | larger videos are refused |
| `MAX_DURATION_MIN` | `60` | longer videos (camera or gallery) are refused with a clear message |
| `MAX_PHOTO_MEGAPIXELS` | `64` | larger photos are refused |
| `STALE_RECORDING_HOURS` | `24` | an upload without a new chunk this long: a camera recording is finished (contiguous prefix), a gallery upload deleted |
| `SWEEP_INTERVAL_MINUTES` | `15` | how often that check runs |
| `FFMPEG_PATH` / `FFPROBE_PATH` / `HEIF_CONVERT_PATH` | `ffmpeg` / `ffprobe` / `heif-convert` | binaries |

## Deploy (Docker behind Caddy)

On the server (Ubuntu ARM64; Docker and Caddy already installed). The image installs `ffmpeg` (5.1) and
`libheif-examples` (heif-convert) from Debian bookworm:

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

`max_size` must stay above `MAX_CHUNK_MB` (8 MB); gallery slices are 4 MB and camera chunks about 1-3 MB, so
10 MB is fine. Caddy does not send HSTS by default; add
`header Strict-Transport-Security "max-age=31536000"` inside the block if you want it.

Data and backups: everything is in `./data` (`recordings.json` + `recordings/`). Back up both together (stop the
container, or copy the index first then the directories). Upgrades: `docker compose up -d --build`; a transcode in
progress is aborted on stop and re-queued on start, without using up an attempt.

### Upgrading from stage 1

- `docker compose up -d --build` with the new Dockerfile (adds `libheif-examples`). Add the new variables to `.env`
  only if you want other values than the defaults.
- The index stays version 1; stage-1 records get the new fields on load (`kind: video`, `origin: camera`,
  `hlsLayout: single` for READY ones, `renditions: []`, `storedBytes` measured at startup) and are written back on
  their next change. Old videos keep their single 720p `hls/index.m3u8` and play as before (tested with a stage-1
  fixture); they are not re-encoded.
- Stage-1 uploads remembered in a phone's localStorage are picked up by the new page once and finished.
- Rollback to stage 1 is not supported once stage-2 records exist (stage 1 knows only `hls/index.m3u8` and no
  photos); back up `data/` before upgrading.

## Limits (honest list)

- **Single user**, no sharing. **Sessions in memory**: a restart means logging in again. **Global login lockout**.
- **Not live**: you can watch only after processing finishes (stage 3).
- **CPU:** a 1080p video takes roughly 2x its length to encode on 2 cores (measured on x86; ARM likely slower), one
  job at a time; a backlog just waits. 60 min per video by default.
- **HDR is not tone-mapped** (plays, but flatter than on the phone).
- **Gallery uploads resume only if the same file is picked again** (the file is not copied into IndexedDB).
- **Camera background:** phones pause the camera when the screen locks or the tab is hidden; switching apps stops
  the recording (what was recorded is safe in IndexedDB).
- **IndexedDB can still be cleared** by the user or by the browser under storage pressure if `persist()` was refused.
- **Not verified on real devices or the production image:** iPhone/Android browsers, Safari's native HLS with the
  master playlist, heif-convert, ffmpeg 5.1 on arm64.
- **iPhone playback uses Safari's native HLS** with the session cookie on same-origin requests (no quality picker
  there: Safari chooses). If a future iOS stops sending SameSite=Strict cookies on media requests, playback there
  would 401; the fallback is hls.js (ManagedMediaSource) or signed media URLs (stage 4).

## Tests

418 tests + 1 skipped in 15 files (vitest). Most use a scriptable fake Transcoder (`test/helpers.ts`: "ok",
"fail", "reject" (a permanent refusal), or "block" until released; it writes the ABR layout and reports progress)
and a ManualClock for the clock AND the timers (no real sleeps). Fake photos processor likewise.

| File | Tests | What |
|---|---|---|
| `ladder.test.ts` | 33 | ladder parsing and errors; rung selection for landscape/portrait 1080p, 720p, 900p (native rung), 780p (no native rung), 640x360, tiny and 4K sources |
| `hls.test.ts` | 41 | bandwidth measurement (tail segment, average floor), CODECS strings, master writer (exact text, sorted), strict master parser and attribute lists, rendition regex |
| `probe.test.ts` | 25 | ffprobe guard (no video, size limits, duration from header / stream / packet scan, the 60 min message), rotation, timeout policy, progress parser (N/A blocks, monotonic, 99 until end, bounded buffer) |
| `media-types.test.ts` | 43 | MIME allow-lists, extension fallback for an empty type, kinds, stored extensions, titles from file names, safe download names |
| `photo.test.ts` | 34 (+1 skipped) | EXIF parser on built fixtures and junk, orientation filters for 1-8, size math, limits; real ffmpeg: all 8 orientations checked by the colours of the upright corners, EXIF/GPS stripped, big PNG scaled and flattened, GIF, junk and huge images refused. HEIC skips without heif-convert |
| `upload-queue.test.ts` | 22 | the browser queue in Node with an in-memory storage and a fake server: persist before upload, delete after ack, reload/resume, backoff and wake, quota fallback, MISSING_CHUNKS, gallery slices, reattach identity (name, size, lastModified, hash), discard, legacy |
| `vault-stage2.test.ts` | 25 | ABR output validation, progress, permanent failures, disk accounting, media allow-list per layout, photos (kind, original kept, download only), gallery origin and the sweep rule, upgrade from a stage-1 fixture (loads, plays, gets migrated fields) |
| `store.test.ts` | 17 | atomic write, reload, failed write leaves memory unchanged, corrupt / invalid indexes, migration of stage-1 records and validation of the new fields |
| `queue.test.ts` | 8 | FIFO, concurrency, dedupe, failing jobs, cancel pending/running, stop |
| `vault-chunks.test.ts` | 47 | MIME families, titles, ids; chunk idempotency / conflict; caps; 507; finish rules and concat order |
| `vault-jobs.test.ts` | 33 | READY layout and cleanup, keepSource, retries, FAILED, delete during a transcode, stale sweep, startup recovery |
| `auth.test.ts` | 27 | hash format, lockout and doubling, parallel guesses, sessions |
| `http.test.ts` | 32 | real server + fetch: headers, auth on /api, /media and /download, CSRF, full flow, error mapping, media types, Range, 20+ traversal probes, both modules served as JavaScript; stage 2 over HTTP (master and rendition routes, storage, progress, photo upload/display/download headers, gallery MIME fallback) |
| `config.test.ts` | 10 | env parsing, defaults and the new variables |
| `ffmpeg.test.ts` | 22 | playlist parsing, process runner (kinds: exit/timeout/abort/spawn, streamed stdout), encode arguments, nice wrapper, probe errors, and the real end-to-end tests below |

**Real ffmpeg end to end** (skipped cleanly without `ffmpeg`/`ffprobe`), each uploaded through the real HTTP API in
chunks (out of order, one duplicate) or as File-style slices, transcoded by the real `FfmpegTranscoder`, then
checked: READY, duration, rendition list and sizes, the master parsed by the strict parser with BANDWIDTH /
AVERAGE-BANDWIDTH equal to a fresh measurement of the segment files and real CODECS, segment boundaries and
keyframe times identical across renditions, master, variant playlist and a 206 range of a segment fetched back
through /media. Wall time from finish to READY in the last of the 10 runs (Windows x86, ffmpeg 9, tests in parallel):

| Clip | Renditions | READY after |
|---|---|---|
| WebM VP8/Opus 6 s 640x360, no header duration (Android Chrome style) | 360p | 1.1 s |
| fragmented MP4 H.264/AAC 6 s, rotate 90 (iPhone Safari style) | 360p (upright 360x640) | 0.8 s |
| WebM 9 s 1080p with audio | 360p, 720p, 1080p | 8.0 s |
| WebM 1 s 1080p without audio | 360p, 720p, 1080p | 1.3 s |
| gallery HEVC 10-bit .mov 4 s 1080p, sent as File slices | 360p, 720p, 1080p, 8-bit H.264 yuv420p | 3.4 s |

The same gallery test refuses an 8 s video with a 5 s cap (FAILED at once, the MAX_DURATION_MIN message, no retry)
and processes a JPEG photo with EXIF orientation 6 (upright, no EXIF in display or thumb, original downloadable).

**IndexedDB in a real browser:** the `openIdbStorage` adapter and a queue "reload" were run once in headless Edge
(chunks listed per id and sorted, Blob round trip, delete of one upload's chunks only, chunks persisted before any
upload, resumed upload sent every chunk, storage empty after finish). Not part of `npm test`.

Flakiness: the full suite was run **10 times in a row: 10/10 green** (418 passed, 1 skipped each; 31-60 s per run).

## Mutation checks

`npm run mutate` (`scripts/mutate.mjs`): deliberate one-snippet bugs in `src/` and `public/upload-queue.js`, one at
a time. The script hashes `src/` + `public/` first, runs the UNMUTATED suite and stops if it fails (a broken baseline
would make every mutant look caught), checks each snippet occurs exactly once (else NOT_APPLIED), runs the full suite
(`--bail=1`, real ffmpeg tests included) per mutant, restores the file byte for byte in a `finally`, and compares the
hash at the end. `--check` only verifies the snippets; `--only=V1,A3` runs a subset.

**Stage 1 (37 mutants): 36 caught, 1 survivor (S1).** Five stage-1 snippets had to follow the code they mutate
(V9, V12, V17 moved to media-types.ts, F1 now swaps landscape/portrait in the ladder scale, F2 reads the lowest
rendition's first segment); they test the same thing as before.

**Stage 2 adds 39 mutants** (ladder, master numbers, rendition regex, download route, media allow-list per layout,
sweep origin rule, permanent failures, storage, progress, migration, MIME/extension, duration cap, timeout cap,
EXIF orientation, photo scaling, and the upload queue: delete-after-ack, persist-before-upload, reattach identity,
quota fallback, slices).

**First full run (baseline passed in 46 s, all 76): 72 caught, 4 survived (S1, L3, PH4, U2), 0 not applied; `src/`
+ `public/` restored exactly (sha256 checked).**

- **L3 -- real gap, closed.** Two rungs with the same bitrate were accepted; the tests only had a lower bitrate on a
  higher rung. New case `360:800,720:800`.
- **U2 -- real gap, closed.** Not deleting the upload record after the 202 healed itself one round trip later
  (the next pump asked the server, got "already finished" and dropped it), so "storage is empty at the end" passed.
  The test now also requires exactly one finish request, no upload-status request and no notice.
- **PH4 -- equivalent.** Dropping `-map_metadata -1` from the display render changes nothing: ffmpeg's JPEG
  output never carries the input's EXIF block. Checked directly with ffmpeg 9: a JPEG with an EXIF APP1 (orientation
  6 + a GPS marker string) rendered with the exact display graph, with and without auto-rotation, gives output with
  no EXIF and no marker. The flag stays as defence in depth (and the job still refuses an output that has EXIF);
  not re-checked on ffmpeg 5.1.
- **S1 -- survivor, accepted (stage 1).** Dropping the fsync of the index temp file before the rename changes
  nothing a test in the same process can see; it only matters on power loss.

**Final run (baseline passes first; all 76 against the final suite): 74 caught, 2 survived (S1 as argued, PH4
equivalent), 0 not applied; `src/` + `public/` restored exactly (sha256 checked).**

| Id | Break | Result |
|---|---|---|
| V1 | same-size different bytes treated as a duplicate (no CHUNK_CONFLICT) | caught |
| V2 | chunks accepted after finish | caught |
| V3 | size cap off by one (exactly at the cap refused) | caught |
| V4 | free-space check ignores the incoming chunk | caught |
| V5 | finish without chunk 0 | caught (closed in stage 1) |
| V6 | chunks beyond the total silently dropped without truncate | caught |
| V7 | finish not idempotent (same total again -> ALREADY_FINISHED) | caught |
| V8 | chunks concatenated in reverse order | caught |
| V9 | one retry too many | caught |
| V10 | PROCESSING not re-queued at startup | caught |
| V11 | a clean shutdown uses up an attempt | caught |
| V12 | keepSource inverted | caught |
| V13 | delete does not wait for the running transcode | caught |
| V14 | stale boundary off by one | caught |
| V15 | sweep counts all chunks, not the contiguous prefix | caught |
| V16 | media served before READY | caught |
| V17 | mime type not anchored at the start | caught (closed in stage 1) |
| V18 | starts without an index although recordings exist (orphan-deletes them) | caught |
| A1 | lockout never enforced | caught |
| A2 | failure counted after the await (check-await-act: parallel guesses slip through) | caught |
| A3 | no backoff growth | caught |
| A4 | session valid at exactly its expiry | caught |
| A5 | a correct login does not reset the failure count | caught (closed in stage 1) |
| H1 | any X-Requested-With value passes CSRF | caught |
| H2 | cookie never Secure | caught |
| H3 | cookie SameSite=Lax | caught |
| H4 | media served without a session | caught |
| H5 | media cacheable by shared caches | caught |
| T1 | segment name regex loosened | caught |
| T2 | unfinished playlist accepted | caught |
| F1 | landscape and portrait swapped in the scale (wrong rendition size) | caught |
| F2 | thumbnail at 1 s even for a clip shorter than that | caught |
| F3 | audio required (a silent recording fails) | caught |
| S1 | index temp file not fsynced before the rename | survived (untestable in-process, see above) |
| S2 | memory updated before the write (a failed write leaves memory ahead of disk) | caught |
| Q1 | one job more than the concurrency | caught |
| Q2 | cancel resolves before the job settled | caught |
| L1 | upscales: rungs above the source are kept | caught |
| L2 | native rung added even when it is barely above the top kept rung | caught |
| L3 | equal bitrates on two rungs accepted | caught (closed: new test) |
| M1 | a tiny final segment sets the peak BANDWIDTH | caught |
| M2 | BANDWIDTH may be below AVERAGE-BANDWIDTH | caught |
| M3 | master variants not sorted by bandwidth | caught |
| M4 | rendition name regex not anchored at the end | caught |
| M5 | parser accepts AVERAGE-BANDWIDTH above BANDWIDTH | caught |
| R1 | originals downloadable without a session | caught |
| R2 | original rendered inline instead of downloaded | caught |
| V19 | any file of a photo (the original) reachable through /media | caught |
| V20 | ABR layout serves top-level files other than master.m3u8 | caught |
| V21 | download route serves a video's source | caught |
| V22 | sweep finishes half a gallery file instead of deleting it | caught |
| V23 | a photo can be origin camera (sweep would finish half a JPEG) | caught |
| V24 | a rejected source (too long, no video) is retried | caught |
| V25 | a READY photo's original is deleted | caught |
| V26 | storage counts upload bytes instead of stored bytes | caught |
| V27 | progress rounds up to 100 before the end | caught |
| S3 | stage-1 records migrate to kind photo | caught |
| S4 | stage-1 READY records migrate to the ABR layout | caught |
| MT1 | no extension fallback for an empty MIME type | caught |
| MT2 | photo MIME not anchored at the end (image/gif+xml, image/pngfoo) | caught |
| MT3 | .mov with an empty type stored as mp4 | caught |
| P1 | duration cap doubled | caught |
| P2 | progress reaches 100% before ffmpeg finished | caught |
| P3 | progress may go backwards | caught |
| P4 | job timeout has no cap | caught |
| PH1 | EXIF orientation 6 rotated the wrong way | caught |
| PH2 | orientation 5 does not swap width and height | caught |
| PH3 | small photos upscaled | caught |
| PH4 | display copy does not strip metadata | equivalent (see above) |
| U1 | local chunk deleted BEFORE the server acked it | caught |
| U2 | finished upload stays in IndexedDB (banner forever) | caught (closed: new test) |
| U3 | reattach ignores lastModified | caught |
| U4 | reattach ignores the first-slice hash | caught |
| U5 | storage full aborts the recording instead of falling back to memory | caught |
| U6 | camera chunks not persisted before upload | caught |
| U7 | last partial slice of a file never uploaded | caught |
