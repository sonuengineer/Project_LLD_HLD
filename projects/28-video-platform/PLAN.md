# B16 Video-heavy social media: plan

## Why this project

Video is the heaviest thing a small server can be asked to handle: large uploads over flaky mobile networks, CPU-bound
transcoding that takes longer than any request, and files that must be served with byte ranges to players that
behave differently on every platform. The "social" part (feeds, counts, caching) is the easy half; this project
builds the video pipeline first and adds the social layer last.

Stage 1 is deliberately personal: ONE owner records on a phone and watches later from any device. No sharing, no
other users. That keeps auth trivial and puts all the effort into the pipeline: chunked upload while recording,
crash-safe state, a transcode queue, HLS output.

## Stages

| Stage | What | Status |
|---|---|---|
| 1 | Private vault: record in the browser, chunks upload while recording, server concatenates and transcodes to 720p HLS, watch from any device | done |
| 2 | Adaptive bitrate (360p / 720p / 1080p, master playlist, quality picker); job hardening (progress, ffprobe guard, scaled timeout, nice, storage report); uploads that survive a closed tab (IndexedDB); gallery video upload; photos | done |
| 3 | Live streaming: the phone's chunks become a rolling live HLS playlist (EVENT / sliding window), watchable while recording, turned into VOD at the end | next |
| 4 | Social: more than one user, a feed, view counts (approximate, batched), a cache layer in front of the media (CDN-style headers, maybe a small edge cache); a job table with cancel/priorities/per-job logs if more than one person uploads | later |

## Stage 1 decisions (one recommendation each)

### Upload: MediaRecorder timeslice chunks, uploaded while recording

`MediaRecorder.start(3000)` emits a Blob every 3 s. Each Blob goes into an in-memory queue that uploads strictly in
order, one at a time (`PUT /api/recordings/:id/chunks/:n`), retrying with exponential backoff and jitter forever while
the page is open. Why: when the owner presses Stop, almost everything is already on the server; a network drop costs
nothing but a wait.

The chunks are NOT independently playable: only chunk 0 has the container header (WebM EBML / MP4 moov or init
segment). They are byte ranges of one continuous file, so concatenating them in order rebuilds exactly what the
browser produced. The server never tries to decode a chunk on its own.

Alternatives rejected: (a) record everything, upload at the end -- a 10-minute recording is a 200 MB upload over a
phone network after the fact, and a tab close loses it all; (b) tus / a resumable-upload protocol -- solves the same
problem with a dependency and a protocol, for one user; (c) WebRTC to the server -- a media server for a stage-1
vault is far too much.

### Chunk idempotency: same n + same bytes = duplicate, different bytes = conflict

A retry after a timeout may re-send a chunk the server already stored. The server compares the bytes with the stored
file: identical -> `200 { duplicate: true }`, nothing changes; different -> `409 CHUNK_CONFLICT`. Comparing bytes (not
a client hash) means the server never trusts the client's claim about what it sent. Each chunk is written to a temp
file, fsynced, renamed into place, and only then recorded in the index. A crash in between leaves a file the index
does not know; it was never acknowledged, so the client re-sends it and the rename replaces it.

Two uploads of the same chunk at the same moment (a retry racing the original) are serialised by a per-recording
mutex, so the byte count can never be added twice.

### finish(): the client says how many chunks there are

`POST /finish { totalChunks }` requires exactly chunks 0..total-1 (else `409 MISSING_CHUNKS` with the list, so the
client can fill gaps) and nothing beyond (else `409 CHUNKS_BEYOND_TOTAL`, unless `truncate: true`). Idempotent: the
same total again returns the current state, a different total is `409 ALREADY_FINISHED`. Why the client decides: only
the recorder knows when the stream ended; the server cannot tell a finished recording from a paused upload.

### Storage: the filesystem + one JSON index, written atomically

`DATA_DIR/recordings.json` holds every recording's metadata; media files live under `recordings/<id>/`. Every change
writes the whole index to a temp file in the same directory, fsyncs it, renames it over the old one, and fsyncs the
directory (Linux). A crash leaves the old index or the new one, never a mix. Writes are synchronous: one owner, a
small file, and it means two changes can never interleave.

The index refuses to load if it is corrupt -- and refuses to start if it is MISSING while `recordings/` holds
directories -- instead of starting empty. Starting empty would make every recording look like an orphan and the
startup cleanup would delete them all.

Rejected: SQLite (`node:sqlite` is not in Node 20 and a native module is a build step on ARM for one table);
a database server (far too much for one user).

### Ids: 128 random bits, lowercase hex, checked by regex everywhere

`crypto.randomBytes(16).toString("hex")`. Lowercase only, because ids become directory names and Windows/macOS
filesystems are case-insensitive. Every id from a URL goes through `/^[0-9a-f]{32}$/` before it touches a path; an
id that fails is `404 UNKNOWN_RECORDING`, the same answer as an unknown one.

### State machine

```
RECORDING --finish / sweep--> PROCESSING --job ok--> READY
                                  |   ^
                      attempts used up  \--retry()-- FAILED
                                  v
                                FAILED
```

Chunks are accepted only while RECORDING. Media is served only when READY.

### Transcoding: one ffmpeg run to 720p H.264/AAC HLS, in an in-process queue

- One quality (short side at most 720, never upscaled, aspect kept, even dimensions), x264 `veryfast` CRF 23,
  `yuv420p`, AAC 128k stereo, keyframes forced every 4 s so HLS segments really are 4 s. Plays everywhere.
- Audio is optional (`-map 0:a:0?`): a recording without a microphone track still works.
- Rotation: ffmpeg auto-rotates by default, so an iPhone file with a rotation tag comes out upright and the
  stored width/height are what the viewer sees (read from the output, not the input).
- Duration comes from the output playlist (sum of `#EXTINF`): a MediaRecorder WebM has no duration in its header.
- Output goes to `hls.tmp/`, is validated (finished VOD playlist, only `seg_NNNNN.ts` names, thumbnail present), then
  renamed to `hls/`. A half-finished output is never where the media route looks (and the media route also requires
  READY).
- Every process: `spawn` with an argument array (never a shell string), killed on abort and on a timeout
  (default 3 h), and awaited until it has exited.
- Queue: in-process, FIFO, concurrency 1 by default (the box has 2 ARM cores; one x264 encode uses both).
- Retries: up to 2 (3 attempts), 30 s apart, then FAILED with the error text. Attempts are counted BEFORE each attempt
  and persisted, so a recording that crashes the server mid-transcode (OOM, say) counts too and cannot loop forever.
  A clean shutdown (SIGTERM) does not count against the recording.
- After READY: chunks are deleted, and the concatenated source too unless `KEEP_SOURCE=1`. Disk is the constraint on
  a small VM; HLS at 720p is the keeper. READY is stored BEFORE the cleanup so a crash in between cannot leave a
  PROCESSING recording without chunks; the next startup finishes the cleanup.
- On FAILED the chunks stay (so `POST /retry` can rebuild), the source is removed.

Rejected for stage 1: a separate worker process or Redis-backed queue (stage 2 maybe); hardware encoders (not
reliably available on the VM).

### Crash recovery at startup

- empty `trash/`, remove leftover temp files;
- remove orphan directories (an id directory the index does not know: a delete that crashed after the index write);
  leave non-id entries alone and log them;
- PROCESSING -> re-queue (or FAILED if every attempt is used up);
- RECORDING -> stays RECORDING: the phone can still upload the missing chunks and finish;
- READY -> redo the post-READY cleanup.

### Delete during a transcode

`delete()` takes the recording out of the index under its mutex (from then on the API says 404 and the job's last
step backs off), then -- outside the mutex -- aborts the job and WAITS until it has settled (ffmpeg exited), then
renames the directory into `trash/` and removes it. The job's final step (`hls.tmp -> hls`, mark READY) runs under the
same mutex and first checks the recording still exists. So nothing can recreate the directory after the delete, and
`DELETE` returns 204 only when the files are gone. A pending retry timer is cancelled.

### Stale RECORDING sweep

Every 15 min: a RECORDING with no new chunk for 24 h (configurable) was abandoned. If it has chunk 0, it is finished
with its contiguous prefix 0..k-1 (chunks after a gap cannot be played without the gap, so they are dropped); with no
chunk 0 it is deleted. Checked again under the recording's mutex, so a chunk arriving at that moment wins.

### Auth: one password, scrypt, in-memory sessions, global lockout

- `OWNER_PASSWORD_HASH` (`scrypt:N:r:p:salt:key`, from `npm run hash-password`) or `OWNER_PASSWORD` (hashed in memory
  at startup). Comparison is always scrypt + `timingSafeEqual`.
- Lockout per server, not per IP: one account, and client IPs behind a proxy are only as good as the trust setting.
  5 failures -> 15 min, each further lock doubles, capped at 24 h; a success resets. The failure is counted before the
  scrypt await, so parallel guesses cannot all slip in (tested). Trade-off: someone can keep the owner locked out of
  NEW logins; existing sessions keep working.
- Sessions: 256-bit random token in an `HttpOnly; SameSite=Strict; Secure` cookie, only its SHA-256 kept server-side,
  absolute expiry (30 days), at most 20. In memory: a restart means logging in again.
- CSRF: SameSite=Strict plus a required `X-Requested-With: vault` header on every non-GET request (a custom header
  forces a CORS preflight cross-site, which this server never approves).

### Frontend: plain HTML/CSS/JS, no build step

Mobile-first; vp8 WebM first (cheap to encode in real time on a phone), then vp9, then MP4 (iPhone Safari). Screen
Wake Lock while recording. Remembers an unfinished recording in localStorage and offers "finish it" (prefix + truncate)
or "discard". Player: on iPhone/iPad (no plain MediaSource, native HLS) uses native playback and never loads hls.js;
elsewhere hls.js 1.5.17 from jsDelivr with an SRI hash; native HLS as the last fallback.

## Stage 2 decisions (one recommendation each)

### ABR ladder: from config, short side decides, never upscale

`RENDITIONS="360:800,720:2500,1080:5000"` (height:videoKbps). A rung is used when its height is at most the
source's SHORT side (portrait phone videos are 1080x1920: the short side is the "p"). A source between two rungs
also gets a native rung at its own size when that is at least 20% above the highest kept rung (900p -> 360/720/900;
780p -> 360/720, because a 780 rung would be almost the same as 720 and cost a whole extra encode); its bitrate is
the next rung's scaled by the pixel ratio. Below the lowest rung: one native rung. Alternative rejected: always
three rungs with upscaling (wastes CPU and bytes, looks no better).

### One ffmpeg process with split, not one process per rendition

Decode once, `split=N`, N x264 outputs. Measured on 2 pinned cores (README): 20 s 1080p 32-40 s vs 36-55 s, 60 s
1080p 116 s vs 113 s -- noise-level differences, never clearly worse. It wins on simplicity: one job, one progress
stream, one timeout, one abort. Per-rendition processes would only help if the rungs ran in parallel on more cores
than we have.

### Not "fast first"

Considered: encode 360p first, publish a master with only 360p, then add 720p/1080p. Rejected for this stage:

- with split, all rungs finish together anyway; fast-first means a second (and third) decode pass, i.e. more total
  CPU on a 2-core box;
- a master playlist that changes after READY conflicts with `Cache-Control: private, max-age=86400` on media (the
  player would keep the 360p-only master for a day) -- it would need a no-cache master and versioned URLs;
- it adds a state ("READY but still improving") to the state machine, the recovery code and the UI.

For a private vault watched "later", waiting ~2x the video length for all qualities is acceptable. Revisit if
stage 3 (live) needs a quick low rung anyway.

### Capped CRF, keyframes by time, master numbers measured

x264 `-crf 23 -maxrate <rung> -bufsize 2x` (`veryfast`, High profile, yuv420p): quality-targeted, with the cap
keeping the peak near the rung so the ladder means something. Keyframes forced every 4 s of source time with scene
cuts off, so every rendition's segments line up. BANDWIDTH / AVERAGE-BANDWIDTH / RESOLUTION / CODECS are measured
from the written segments (README explains the peak rule) instead of being copied from the config, because a capped
CRF stream is often far below its cap and a too-high BANDWIDTH makes players pick too low.

### Layout and migration: per-record `hlsLayout`, index stays version 1

New records: `hls/master.m3u8 + hls/<h>p/index.m3u8 + seg_NNNNN.ts`. Stage-1 records keep `hls/index.m3u8` and are
marked `hlsLayout: "single"` on load; nothing is re-encoded. The fields are additive with defaults, so the index
version stays 1 and the loader fills them in memory (written back on the next change). The media allow-list is
decided per record (single: flat files; abr: master + the record's own renditions; photo: thumb + display), so a
URL can never reach a file of the wrong shape.

### Job hardening: guard first, permanent vs retryable failures, scaled timeout, nice

ffprobe before any encode; a refused source (too long, too big, no video, unreadable) is a `TranscodeRejected` and
goes to FAILED at once -- retrying it would only burn CPU three times. A missing ffprobe or a crash stays retryable.
The timeout is `clamp(duration x 8, 10 min, 180 min)`, so a 1 min clip that hangs is killed in 10 min instead of 3 h.
ffmpeg runs under `nice -n 10` with 2 threads. Progress is kept in memory only (it is meaningless after a restart,
and writing it to the index every second would be wasted fsyncs).

`MAX_DURATION_MIN` (60) applies to camera recordings too: a 61-minute recording is refused after upload, with the
message in the library. Recording that long on a phone is unusual; raising the limit is one variable.

Not done from the original stage-2 row: a separate job table, cancel/priorities and per-job log files. The record
itself is the job (state, attempts, error, progress); delete already cancels a running job. They are not needed
for one owner and stay on the list for stage 4.

### Uploads that survive a closed tab: one IndexedDB database, persist first, delete after ack

One database `vault-uploads` with two object stores (`uploads`, `chunks` keyed `[id, n]`) instead of one database
per recording: one schema/upgrade path, one place to list "N videos waiting", and deleting an upload is one
transaction over a key range. A camera chunk is written to IndexedDB before it is offered to the network and deleted
only after the server's 2xx; a crash between the ack and the delete just re-sends a chunk the server answers with
"200 duplicate" (or the upload-status check drops it first). The queue is a plain ES module with injected storage,
fetch, clock and hash, so its logic is tested in Node with an in-memory storage -- no fake-indexeddb dependency; the
small real adapter was checked in a headless browser.

### Gallery files: slices of the File, metadata-only resume

A gallery video is sent as 4 MB `File.slice()`s through the same chunk API and queue. The file is NOT copied into
IndexedDB (it may be gigabytes); after a reload the owner picks the same file again, recognised by name, size,
lastModified and the SHA-256 of the first slice (cheap, and catches a different file with the same name). The
server accepts a wider MIME list and falls back to the file extension when the browser sends no type.

Sweep rule: a stale camera recording is finished from its contiguous prefix (a WebM prefix is a playable video), but
a stale gallery upload is deleted -- half an MP4 (index often at the end) or half a JPEG is not a usable file.

### HEVC / 10-bit / HDR -> 8-bit H.264, no tone-mapping

Every output is 8-bit H.264 yuv420p for universal playback. HDR is not tone-mapped (CPU cost on 2 cores, not
verified on ffmpeg 5.1): it plays, looking flatter. Documented as a limit.

### Photos: ffmpeg + EXIF in TypeScript + heif-convert; original only as an attachment

- Same record type with `kind: "photo"`, same chunked upload and queue, a different job: display copy (long edge
  2048, JPEG ~q82) and thumbnail (400), EXIF orientation applied, no metadata in either.
- Tools: ffmpeg is already in the image; bookworm's ffmpeg 5.1 does not apply JPEG EXIF orientation and cannot
  decode HEIC, so the orientation tag is parsed in TypeScript (about 30 bounds-checked lines) and applied with
  transpose/flip under `-noautorotate`, and HEIC/HEIF is first converted by `heif-convert` (apt `libheif-examples`).
  Rejected: `sharp` (a native npm dependency, and its prebuilt libvips has no HEVC HEIC decoder), ImageMagick
  (big, and its HEIC support depends on the same libheif).
- The original is kept unchanged (it is the owner's file, EXIF and GPS included) and served only through
  `/download/:id` as an octet-stream attachment; `/media` never serves it.
- Old records migrate to `kind: "video"`.

## Not in scope for stage 1

More than one user or sharing; multiple qualities / ABR and uploads that survive a closed tab (both done in stage 2);
live viewing; thumbnails strip / seek previews; subtitles; quotas per user; S3-style object storage; horizontal
scaling (the queue and sessions are in-process by design).

## Not in scope for stage 2

Live viewing (stage 3); HDR tone-mapping; fast-first publishing; a separate job table, priorities and per-job log
files; copying gallery files into IndexedDB; photo albums, EXIF display or editing; video trimming; re-encoding
stage-1 videos into the ladder (possible later as a one-off job).
