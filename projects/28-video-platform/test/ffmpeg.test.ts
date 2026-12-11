// FfmpegTranscoder: unit tests for the playlist check and the process runner (no ffmpeg needed), and ONE real
// end-to-end path: ffmpeg makes short clips the way phones would send them (Android Chrome: WebM VP8/Opus;
// iPhone Safari: fragmented MP4 H.264/AAC, here with a 90-degree rotation tag; plus a 1-second clip with no audio
// track at 1080p), they are split into byte chunks, uploaded through the real HTTP API, finished, transcoded by
// the real FfmpegTranscoder, and the HLS output is checked and fetched back through /media. Skipped cleanly when
// ffmpeg/ffprobe are not on PATH.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword, OwnerAuth, parsePasswordHash } from "../src/auth.js";
import { commandWorks, FfmpegTranscoder, ProcessError, run } from "../src/ffmpeg.js";
import { measureBandwidth, parseMasterPlaylist } from "../src/hls.js";
import { parseLadder } from "../src/ladder.js";
import { exifOrientation, FfmpegPhotoProcessor, hasExif } from "../src/photo.js";
import { createApp, readCookie } from "../src/http/app.js";
import { parseVodPlaylist, TranscodeRejected } from "../src/transcoder.js";
import { Vault } from "../src/vault.js";
import { tempDir } from "./helpers.js";

const HAVE_FFMPEG = (await commandWorks("ffmpeg")) && (await commandWorks("ffprobe"));

describe("parseVodPlaylist", () => {
  const ok = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4.0,\nseg_00000.ts\n#EXTINF:2.033333,\nseg_00001.ts\n#EXT-X-ENDLIST\n";

  it("reads segments and sums the duration", () => {
    const p = parseVodPlaylist(ok);
    expect(p.segments).toEqual([
      { durationSec: 4, uri: "seg_00000.ts" },
      { durationSec: 2.033333, uri: "seg_00001.ts" },
    ]);
    expect(p.durationSec).toBe(6.033);
    expect(parseVodPlaylist(ok.replace(/\n/g, "\r\n")).segments).toHaveLength(2);
  });

  it.each([
    ["no header", ok.replace("#EXTM3U\n", "")],
    ["not finished", ok.replace("#EXT-X-ENDLIST\n", "")],
    ["not VOD", ok.replace("#EXT-X-PLAYLIST-TYPE:VOD\n", "")],
    ["no segments", "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-ENDLIST\n"],
    ["a remote segment", ok.replace("seg_00001.ts", "https://evil.example/x.ts")],
    ["a traversal segment", ok.replace("seg_00001.ts", "../seg_00001.ts")],
    ["a segment without EXTINF", ok.replace("#EXTINF:4.0,\n", "")],
    ["a bad duration", ok.replace("#EXTINF:4.0,", "#EXTINF:abc,")],
  ])("rejects a playlist with %s", (_n, text) => {
    expect(() => parseVodPlaylist(text)).toThrow();
  });
});

describe("run()", () => {
  const node = process.execPath;

  it("resolves with stdout on exit 0", async () => {
    expect(await run(node, ["-e", "process.stdout.write('hi')"], new AbortController().signal, 10_000)).toBe("hi");
  });

  it("rejects with the end of stderr on a non-zero exit", async () => {
    await expect(run(node, ["-e", "console.error('bad input'); process.exit(3)"], new AbortController().signal, 10_000)).rejects.toThrow(
      /exited with 3: bad input/,
    );
  });

  it("kills a process that runs past the timeout, and only settles after it exited", async () => {
    const t0 = Date.now();
    await expect(run(node, ["-e", "setTimeout(() => {}, 60000)"], new AbortController().signal, 300)).rejects.toThrow(/timed out after 300 ms/);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it("kills on abort", async () => {
    const c = new AbortController();
    const p = run(node, ["-e", "setTimeout(() => {}, 60000)"], c.signal, 60_000);
    setTimeout(() => c.abort(), 100);
    await expect(p).rejects.toThrow(/aborted/);
    await expect(run(node, ["-e", ""], c.signal, 1000)).rejects.toThrow(/not started: aborted/);
  });

  it("reports a command that does not exist", async () => {
    await expect(run("no-such-command-xyz", [], new AbortController().signal, 1000)).rejects.toThrow(/could not start/);
    expect(await commandWorks("no-such-command-xyz")).toBe(false);
  });
});

describe("FfmpegTranscoder arguments", () => {
  const ladder = parseLadder("360:800,720:2500,1080:5000");

  it("one process, split into one capped-CRF x264 HLS output per rung, keyframes forced by time, scene cuts off", () => {
    const t = new FfmpegTranscoder({ threads: 2 });
    const args = t.encodeArgs("/in/source.webm", "/out", ladder);
    const joined = args.join(" ");
    expect(args.filter((a) => a === "-i")).toHaveLength(1); // decoded once
    expect(args[args.indexOf("-i") + 1]).toBe("/in/source.webm");
    expect(args).toContain("-nostdin");
    expect(joined).toContain("-nostats -progress pipe:1");
    const graph = args[args.indexOf("-filter_complex") + 1]!;
    expect(graph).toBe(
      "[0:v:0]split=3[s0][s1][s2];" +
        "[s0]scale=w='if(gte(iw,ih),-2,360)':h='if(gte(iw,ih),360,-2)',format=yuv420p[v0];" +
        "[s1]scale=w='if(gte(iw,ih),-2,720)':h='if(gte(iw,ih),720,-2)',format=yuv420p[v1];" +
        "[s2]scale=w='if(gte(iw,ih),-2,1080)':h='if(gte(iw,ih),1080,-2)',format=yuv420p[v2]",
    );
    // Threads bounded everywhere: decoder, filter graph, each encoder.
    expect(args.filter((a, i) => a === "-threads" && args[i + 1] === "2")).toHaveLength(4);
    expect(joined).toContain("-filter_complex_threads 2");
    expect(args.filter((a) => a === "-sc_threshold")).toHaveLength(3);
    expect(args.filter((a) => a === "expr:gte(t,n_forced*4)")).toHaveLength(3);
    for (const [i, kbps, akbps, name] of [[0, 800, 96, "360p"], [1, 2500, 128, "720p"], [2, 5000, 128, "1080p"]] as const) {
      expect(joined).toContain(`-map [v${i}] -map 0:a:0? -c:v libx264 -preset veryfast -crf 23 -maxrate ${kbps}k -bufsize ${kbps * 2}k -profile:v high -pix_fmt yuv420p`);
      expect(joined).toContain(`-hls_segment_filename ${join("/out", name, "seg_%05d.ts")} ${join("/out", name, "index.m3u8")}`);
      expect(joined).toContain(`-b:a ${akbps}k`);
    }
    expect(joined).toContain("-f hls -hls_time 4 -hls_playlist_type vod -hls_flags independent_segments");
    expect(args).not.toContain("-noautorotate");
  });

  it("a single rung needs no split", () => {
    const args = new FfmpegTranscoder().encodeArgs("/in/s.webm", "/out", [ladder[0]!]);
    expect(args[args.indexOf("-filter_complex") + 1]).toBe("[0:v:0]scale=w='if(gte(iw,ih),-2,360)':h='if(gte(iw,ih),360,-2)',format=yuv420p[v0]");
    expect(() => new FfmpegTranscoder().encodeArgs("/in/s.webm", "/out", [])).toThrow(RangeError);
  });

  it("wraps the command in nice only when asked", () => {
    expect(new FfmpegTranscoder().niced("ffmpeg", ["-i", "x"])).toEqual(["ffmpeg", ["-i", "x"]]);
    expect(new FfmpegTranscoder({ niceness: 10 }).niced("ffmpeg", ["-i", "x"])).toEqual(["nice", ["-n", "10", "ffmpeg", "-i", "x"]]);
  });
});

describe("run() stage 2", () => {
  const node = process.execPath;
  it("streams stdout to onStdout instead of collecting it", async () => {
    const seen: string[] = [];
    const out = await run(node, ["-e", "process.stdout.write('a=1\\nprogress=end\\n')"], new AbortController().signal, 10_000, { onStdout: (d) => seen.push(d) });
    expect(out).toBe("");
    expect(seen.join("")).toBe("a=1\nprogress=end\n");
  });

  it("tags its errors with a kind (exit / timeout / abort / spawn), so a probe can tell a bad file from a missing tool", async () => {
    const kind = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ProcessError ? e.kind : "other"));
    expect(await kind(run(node, ["-e", "process.exit(2)"], new AbortController().signal, 10_000))).toBe("exit");
    expect(await kind(run(node, ["-e", "setTimeout(() => {}, 60000)"], new AbortController().signal, 200))).toBe("timeout");
    expect(await kind(run("no-such-command-xyz", [], new AbortController().signal, 1000))).toBe("spawn");
    const c = new AbortController();
    c.abort();
    expect(await kind(run(node, ["-e", ""], c.signal, 1000))).toBe("abort");
  });

  it("probeSource turns an unreadable file into a permanent TranscodeRejected, but a missing ffprobe is not permanent", async () => {
    const dir = tempDir();
    const junk = join(dir, "junk.webm");
    writeFileSync(junk, "this is not a video");
    if (HAVE_FFMPEG) {
      await expect(new FfmpegTranscoder().probeSource(junk, new AbortController().signal)).rejects.toBeInstanceOf(TranscodeRejected);
    }
    const missing = new FfmpegTranscoder({ ffprobePath: "no-such-ffprobe-xyz" }).probeSource(junk, new AbortController().signal);
    await expect(missing).rejects.toThrow(/could not start/);
    await expect(missing).rejects.not.toBeInstanceOf(TranscodeRejected);
  });
});

// ------------------------------------------------------------------ real ffmpeg, end to end over HTTP

const servers: Server[] = [];
const vaults: Vault[] = [];
afterEach(async () => {
  for (const v of vaults.splice(0)) await v.close();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

function ffmpeg(args: string[]): boolean {
  return spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "ignore" }).status === 0;
}

interface Clip {
  name: string;
  mimeType: string;
  file: string;
  durationSec: number;
  /** Size of the TOP rendition. */
  width: number;
  height: number;
  renditions: string[];
  audio: boolean;
  segmentsAtLeast: number;
}

function makeClips(dir: string): Clip[] {
  const clips: Clip[] = [];
  // Android Chrome style: WebM VP8 + Opus, landscape 640x360, 6 s, written as a live stream (no duration in the
  // header, like MediaRecorder output, so the duration comes from the packet scan). 360p source -> only 360p.
  const webm = join(dir, "android.webm");
  const okWebm = ffmpeg([
    "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=6",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
    "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "600k", "-c:a", "libopus", "-shortest", "-f", "webm", "-live", "1", webm,
  ]);
  expect(okWebm).toBe(true);
  clips.push({ name: "webm vp8/opus 6 s 640x360 (no header duration)", mimeType: "video/webm;codecs=vp8,opus", file: webm, durationSec: 6, width: 640, height: 360, renditions: ["360p"], audio: true, segmentsAtLeast: 2 });

  // iPhone Safari style: fragmented MP4, H.264 + AAC, recorded landscape but tagged "rotate 90" (phone held
  // upright). The output must come out upright: 360x640.
  const plain = join(dir, "plain.mp4");
  const frag = join(dir, "iphone.mp4");
  expect(
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=330:duration=6",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", plain,
    ]),
  ).toBe(true);
  const rotated = ffmpeg(["-display_rotation:v:0", "90", "-i", plain, "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", frag]);
  if (rotated) {
    clips.push({ name: "fragmented mp4 h264/aac, rotate 90", mimeType: "video/mp4;codecs=avc1,mp4a.40.2", file: frag, durationSec: 6, width: 360, height: 640, renditions: ["360p"], audio: true, segmentsAtLeast: 2 });
  } else {
    // ffmpeg older than 6 has no -display_rotation: test the fragmented MP4 without the tag.
    expect(ffmpeg(["-i", plain, "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", frag])).toBe(true);
    clips.push({ name: "fragmented mp4 h264/aac", mimeType: "video/mp4", file: frag, durationSec: 6, width: 640, height: 360, renditions: ["360p"], audio: true, segmentsAtLeast: 2 });
  }

  // 1080p WebM with audio, 9 s: the full ladder 360/720/1080, three segments each, keyframes aligned.
  const full = join(dir, "full.webm");
  expect(
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=9",
      "-f", "lavfi", "-i", "sine=frequency=550:duration=9",
      "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "3M", "-c:a", "libopus", "-shortest", "-f", "webm", full,
    ]),
  ).toBe(true);
  clips.push({ name: "webm 9 s 1080p with audio", mimeType: "video/webm;codecs=vp8,opus", file: full, durationSec: 9, width: 1920, height: 1080, renditions: ["360p", "720p", "1080p"], audio: true, segmentsAtLeast: 3 });

  // 1 s, 1080p, no audio track: all three renditions, no mp4a in CODECS, thumbnail from the first frame.
  const short = join(dir, "short.webm");
  expect(
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=30:duration=1", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-f", "webm", short]),
  ).toBe(true);
  clips.push({ name: "webm 1 s 1080p without audio", mimeType: "video/webm", file: short, durationSec: 1, width: 1920, height: 1080, renditions: ["360p", "720p", "1080p"], audio: false, segmentsAtLeast: 1 });
  return clips;
}

/** Key frame timestamps of a rendition, read through its playlist (ffprobe's HLS demuxer). */
function keyframeTimes(playlist: string): number[] {
  const r = spawnSync(
    "ffprobe",
    ["-v", "error", "-allowed_extensions", "ALL", "-select_streams", "v:0", "-skip_frame", "nokey", "-show_entries", "frame=pts_time", "-of", "csv=p=0", playlist],
    { encoding: "utf8" },
  );
  expect(r.status, r.stderr).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.replace(/,+$/, "").trim())
    .filter((l) => l !== "" && l !== "N/A")
    .map(Number);
}

describe.skipIf(!HAVE_FFMPEG)("real ffmpeg end to end over HTTP", () => {
  it("record-style chunks -> upload -> finish -> ABR HLS (master + renditions) + thumbnail, for WebM, fragmented MP4, full 1080p and a silent clip", async () => {
    const work = tempDir();
    const dataDir = join(work, "data");
    const progressSeen: number[] = [];
    const vault = await Vault.open({ dataDir, transcoder: new FfmpegTranscoder({ threads: 2 }), minFreeBytes: 0, log: () => {} });
    vaults.push(vault);
    const auth = new OwnerAuth({ passwordHash: parsePasswordHash(await hashPassword("e2e password 1234", { N: 2 ** 14, r: 8, p: 1 })) });
    const server = await new Promise<Server>((resolve) => {
      const s = createApp({ vault, auth, cookieSecure: false }).listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const h = { "x-requested-with": "vault" };
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ password: "e2e password 1234" }) });
    const cookie = `vault_session=${readCookie(login.headers.get("set-cookie")!.split(";")[0], "vault_session")}`;

    for (const clip of makeClips(work)) {
      const bytes = readFileSync(clip.file);
      const created = await fetch(`${base}/api/recordings`, {
        method: "POST",
        headers: { ...h, cookie, "content-type": "application/json" },
        body: JSON.stringify({ mimeType: clip.mimeType, title: clip.name }),
      });
      expect(created.status, clip.name).toBe(201);
      const id = ((await created.json()) as { id: string }).id;

      // Byte chunks, like MediaRecorder timeslices (only chunk 0 has the header). Upload them out of order and
      // send one twice, as a flaky network would.
      const size = Math.ceil(bytes.length / 7);
      const chunks: Buffer[] = [];
      for (let off = 0; off < bytes.length; off += size) chunks.push(bytes.subarray(off, off + size));
      const order = [...chunks.keys()].reverse();
      order.push(0);
      for (const n of order) {
        const r = await fetch(`${base}/api/recordings/${id}/chunks/${n}`, { method: "PUT", headers: { ...h, cookie, "content-type": clip.mimeType }, body: chunks[n]! });
        expect([200, 201], `${clip.name} chunk ${n}`).toContain(r.status);
      }
      const t0 = Date.now();
      const fin = await fetch(`${base}/api/recordings/${id}/finish`, { method: "POST", headers: { ...h, cookie, "content-type": "application/json" }, body: JSON.stringify({ totalChunks: chunks.length }) });
      expect(fin.status, clip.name).toBe(202);

      let view: Record<string, unknown> = {};
      const until = Date.now() + 120_000;
      while (Date.now() < until) {
        view = (await (await fetch(`${base}/api/recordings/${id}`, { headers: { cookie } })).json()) as Record<string, unknown>;
        if (typeof view.progress === "number") progressSeen.push(view.progress);
        if (view.state === "READY" || view.state === "FAILED") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const wallMs = Date.now() - t0;
      expect(view.state, `${clip.name}: ${String(view.error)}`).toBe("READY");
      console.log(`e2e ${clip.name}: READY after ${wallMs} ms (renditions ${clip.renditions.join(", ")})`);
      expect(Math.abs((view.durationSec as number) - clip.durationSec), clip.name).toBeLessThan(0.5);
      expect([view.width, view.height], clip.name).toEqual([clip.width, clip.height]);
      expect(view.hlsLayout).toBe("abr");
      expect(view.playlistUrl).toBe(`/media/${id}/master.m3u8`);
      expect((view.renditions as Array<{ name: string }>).map((r) => r.name), clip.name).toEqual(clip.renditions);

      // READY is stored BEFORE the chunks and source are removed (see runJob), so wait for the job to end.
      await vault.idle();
      const dir = join(dataDir, "recordings", id);
      const hls = join(dir, "hls");
      expect(readdirSync(dir).sort(), clip.name).toEqual(["hls", "thumb.jpg"]); // chunks and source removed
      expect(readdirSync(hls).sort(), clip.name).toEqual([...clip.renditions, "master.m3u8"].sort());

      // The master playlist: one valid variant per rendition, numbers measured from the files on disk.
      const variants = parseMasterPlaylist(readFileSync(join(hls, "master.m3u8"), "utf8"));
      expect(variants.map((v) => v.name), clip.name).toEqual(clip.renditions);
      const segmentLists: number[][] = [];
      for (const v of variants) {
        const playlist = parseVodPlaylist(readFileSync(join(hls, v.name, "index.m3u8"), "utf8"));
        expect(playlist.segments.length, `${clip.name} ${v.name}`).toBeGreaterThanOrEqual(clip.segmentsAtLeast);
        const stats = playlist.segments.map((s) => ({ durationSec: s.durationSec, bytes: statSync(join(hls, v.name, s.uri)).size }));
        expect({ bandwidth: v.bandwidth, averageBandwidth: v.averageBandwidth }, `${clip.name} ${v.name}`).toEqual(measureBandwidth(stats, 4));
        expect(Math.min(v.width, v.height), `${clip.name} ${v.name}`).toBe(Number(v.name.slice(0, -1)));
        expect(v.codecs, clip.name).toMatch(clip.audio ? /^avc1\.64[0-9a-f]{4},mp4a\.40\.2$/ : /^avc1\.64[0-9a-f]{4}$/);
        segmentLists.push(playlist.segments.map((s) => s.durationSec));
      }
      const top = variants.at(-1)!;
      expect([top.width, top.height], clip.name).toEqual([clip.width, clip.height]);
      // Bandwidth rises with the rendition.
      for (let i = 1; i < variants.length; i++) expect(variants[i]!.averageBandwidth).toBeGreaterThan(variants[i - 1]!.averageBandwidth);

      // Aligned: every rendition has the same segment boundaries, and the same key frame times.
      for (const list of segmentLists.slice(1)) expect(list, clip.name).toEqual(segmentLists[0]);
      if (variants.length > 1) {
        const keys = variants.map((v) => keyframeTimes(join(hls, v.name, "index.m3u8")));
        expect(keys[0]!.length, clip.name).toBeGreaterThanOrEqual(clip.segmentsAtLeast);
        for (const k of keys.slice(1)) expect(k, clip.name).toEqual(keys[0]);
      }

      const thumb = readFileSync(join(dir, "thumb.jpg"));
      expect(thumb.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])), clip.name).toBe(true);

      // And back out through the media route, the way the player fetches it.
      const master = await fetch(`${base}/media/${id}/master.m3u8`, { headers: { cookie } });
      expect(master.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
      expect(await master.text()).toContain("#EXT-X-STREAM-INF:");
      const low = clip.renditions[0]!;
      const m3u8 = await fetch(`${base}/media/${id}/${low}/index.m3u8`, { headers: { cookie } });
      expect(await m3u8.text()).toContain("#EXT-X-ENDLIST");
      const seg = await fetch(`${base}/media/${id}/${low}/seg_00000.ts`, { headers: { cookie, range: "bytes=0-187" } });
      expect(seg.status).toBe(206);
      const head = Buffer.from(await seg.arrayBuffer());
      expect(head.length).toBe(188);
      expect(head[0]).toBe(0x47); // MPEG-TS sync byte
    }
    // Progress is reported while a job runs (polled every 50 ms; the 9 s 1080p clip takes long enough to see it).
    expect(progressSeen.length).toBeGreaterThan(0);
    expect(progressSeen.every((p) => p >= 0 && p <= 100)).toBe(true);
  });
});

describe.skipIf(!HAVE_FFMPEG)("real ffmpeg: gallery uploads (video slices, duration cap, photo)", () => {
  it("an iPhone-style HEVC 10-bit .mov uploaded as File slices -> 8-bit H.264 ABR; a too-long video is refused clearly; a JPEG photo is oriented and stripped", async () => {
    const work = tempDir();
    const dataDir = join(work, "data");
    const vault = await Vault.open({
      dataDir,
      transcoder: new FfmpegTranscoder({ threads: 2, limits: { maxSide: 4096, minSide: 64, maxDurationSec: 5 } }),
      photos: new FfmpegPhotoProcessor(),
      minFreeBytes: 0,
      maxAttempts: 3,
      log: () => {},
    });
    vaults.push(vault);
    const auth = new OwnerAuth({ passwordHash: parsePasswordHash(await hashPassword("e2e password 1234", { N: 2 ** 14, r: 8, p: 1 })) });
    const server = await new Promise<Server>((resolve) => {
      const s = createApp({ vault, auth, cookieSecure: false }).listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const h = { "x-requested-with": "vault" };
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ password: "e2e password 1234" }) });
    const cookie = `vault_session=${readCookie(login.headers.get("set-cookie")!.split(";")[0], "vault_session")}`;
    const json = { ...h, cookie, "content-type": "application/json" };

    /** Uploads a file the way the web app does in file mode: fixed-size slices, the last one partial. */
    async function upload(file: string, fileName: string, sliceBytes: number): Promise<{ id: string; view: Record<string, unknown> }> {
      const bytes = readFileSync(file);
      const created = await fetch(`${base}/api/recordings`, { method: "POST", headers: json, body: JSON.stringify({ mimeType: "", fileName, origin: "file" }) });
      expect(created.status, fileName).toBe(201);
      const id = ((await created.json()) as { id: string }).id;
      const total = Math.ceil(bytes.length / sliceBytes);
      for (let n = 0; n < total; n++) {
        const r = await fetch(`${base}/api/recordings/${id}/chunks/${n}`, { method: "PUT", headers: { ...h, cookie }, body: bytes.subarray(n * sliceBytes, (n + 1) * sliceBytes) });
        expect(r.status, `${fileName} slice ${n}`).toBe(201);
      }
      const fin = await fetch(`${base}/api/recordings/${id}/finish`, { method: "POST", headers: json, body: JSON.stringify({ totalChunks: total }) });
      expect(fin.status).toBe(202);
      let view: Record<string, unknown> = {};
      const until = Date.now() + 120_000;
      while (Date.now() < until) {
        view = (await (await fetch(`${base}/api/recordings/${id}`, { headers: { cookie } })).json()) as Record<string, unknown>;
        if (view.state === "READY" || view.state === "FAILED") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await vault.idle();
      return { id, view };
    }

    // HEVC Main 10 in a .mov with the hvc1 tag (how iPhones store it), 4 s 1080p, AAC.
    const mov = join(work, "IMG_0001.MOV");
    const hevc = ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", "-x265-params", "log-level=error",
      "-c:a", "aac", "-shortest", "-f", "mov", mov,
    ]);
    let videoFile = mov;
    if (!hevc) {
      // no libx265 in this ffmpeg build: an H.264 .mov instead (still a quicktime container from the gallery)
      videoFile = join(work, "IMG_0001b.MOV");
      expect(ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=4", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-f", "mov", videoFile])).toBe(true);
    }
    const t0 = Date.now();
    const v = await upload(videoFile, "IMG_0001.MOV", 64 * 1024 + 7); // odd slice size: the last slice is partial
    console.log(`e2e gallery ${hevc ? "HEVC 10-bit" : "H.264"} .mov 4 s 1080p: READY after ${Date.now() - t0} ms`);
    expect(v.view.state, String(v.view.error)).toBe("READY");
    expect(v.view).toMatchObject({ kind: "video", origin: "file", title: "IMG_0001", mimeType: "video/quicktime", width: 1920, height: 1080 });
    const vdir = join(dataDir, "recordings", v.id);
    const variants = parseMasterPlaylist(readFileSync(join(vdir, "hls", "master.m3u8"), "utf8"));
    expect(variants.map((x) => x.name)).toEqual(["360p", "720p", "1080p"]);
    for (const x of variants) expect(x.codecs).toMatch(/^avc1\.64/); // 8-bit High profile: "High 10" would not parse
    const pix = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt,codec_name", "-of", "csv=p=0", join(vdir, "hls", "1080p", "seg_00000.ts")], { encoding: "utf8" });
    expect(new Set(pix.stdout.split(/\r?\n/).filter((x) => x.trim() !== ""))).toEqual(new Set(["h264,yuv420p"]));

    // Over the duration cap (5 s here): refused permanently with a clear message, after ONE attempt.
    const long = join(work, "long.mp4");
    expect(ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=8", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", long])).toBe(true);
    const l = await upload(long, "long.mp4", 50_000);
    expect(l.view).toMatchObject({ state: "FAILED", attempts: 1 });
    expect(l.view.error).toBe("the video is 8 s long; this server accepts at most 5 s (MAX_DURATION_MIN)");

    // A JPEG photo with EXIF orientation 6 (phone held upright) and a GPS block.
    const jpg = join(work, "base.jpg");
    expect(ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=60x40", "-frames:v", "1", jpg])).toBe(true);
    const plainJpeg = readFileSync(jpg);
    const exif = Buffer.from(
      "ffe1002a457869660000" + "49492a0008000000" + "0100" + "120103000100000006000000" + "00000000" + "0000000000000000",
      "hex",
    );
    exif.writeUInt16BE(exif.length - 2, 2);
    const withTag = Buffer.concat([plainJpeg.subarray(0, 2), exif, plainJpeg.subarray(2)]);
    expect(exifOrientation(withTag)).toBe(6);
    const photoFile = join(work, "IMG_0002.JPG");
    writeFileSync(photoFile, withTag);
    const p = await upload(photoFile, "IMG_0002.JPG", 1000);
    expect(p.view, String(p.view.error)).toMatchObject({ state: "READY", kind: "photo", width: 40, height: 60 }); // upright
    const display = Buffer.from(await (await fetch(`${base}${p.view.displayUrl as string}`, { headers: { cookie } })).arrayBuffer());
    expect(hasExif(display)).toBe(false);
    const original = Buffer.from(await (await fetch(`${base}${p.view.downloadUrl as string}`, { headers: { cookie } })).arrayBuffer());
    expect(original.equals(withTag)).toBe(true); // the original keeps its EXIF: it is the owner's own file
  });
});
