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
| 1 | Private vault: record in the browser, chunks upload while recording, server concatenates and transcodes to 720p HLS, watch from any device | this |
| 2 | Multiple qualities (e.g. 360p / 720p / 1080p) + a master playlist; background job hardening (job table, progress, cancel, priorities, per-job logs); resumable upload that survives a closed tab (chunks persisted in IndexedDB, re-sent on next visit) | next |
| 3 | Live streaming: the phone's chunks become a rolling live HLS playlist (EVENT / sliding window), watchable while recording, turned into VOD at the end | later |
| 4 | Social: more than one user, a feed, view counts (approximate, batched), a cache layer in front of the media (CDN-style headers, maybe a small edge cache) | later |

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

## Not in scope for stage 1

More than one user or sharing; multiple qualities / ABR; live viewing; uploads that survive a closed tab (stage 2:
IndexedDB); thumbnails strip / seek previews; subtitles; quotas per user; S3-style object storage; horizontal
scaling (the queue and sessions are in-process by design).
