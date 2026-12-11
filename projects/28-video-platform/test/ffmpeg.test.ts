// FfmpegTranscoder: unit tests for the playlist check and the process runner (no ffmpeg needed), and ONE real
// end-to-end path: ffmpeg makes short clips the way phones would send them (Android Chrome: WebM VP8/Opus;
// iPhone Safari: fragmented MP4 H.264/AAC, here with a 90-degree rotation tag; plus a 1-second clip with no audio
// track at 1080p), they are split into byte chunks, uploaded through the real HTTP API, finished, transcoded by
// the real FfmpegTranscoder, and the HLS output is checked and fetched back through /media. Skipped cleanly when
// ffmpeg/ffprobe are not on PATH.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword, OwnerAuth, parsePasswordHash } from "../src/auth.js";
import { commandWorks, FfmpegTranscoder, run } from "../src/ffmpeg.js";
import { createApp, readCookie } from "../src/http/app.js";
import { parseVodPlaylist } from "../src/transcoder.js";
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
  it("720p max short side, yuv420p, x264 veryfast crf 23, optional audio, 4 s VOD HLS with forced keyframes", () => {
    const args = new FfmpegTranscoder().hlsArgs("/in/source.webm", "/out");
    const joined = args.join(" ");
    expect(args).toContain("-nostdin");
    expect(joined).toContain("-map 0:v:0 -map 0:a:0?");
    expect(joined).toContain("min(720,iw)");
    expect(joined).toContain("min(720,ih)");
    expect(joined).toContain("format=yuv420p");
    expect(joined).toContain("-c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p");
    expect(joined).toContain("-force_key_frames expr:gte(t,n_forced*4)");
    expect(joined).toContain("-c:a aac");
    expect(joined).toContain("-f hls -hls_time 4 -hls_playlist_type vod");
    expect(args).not.toContain("-noautorotate");
    expect(args.at(-1)).toBe(join("/out", "index.m3u8"));
    expect(args[args.indexOf("-hls_segment_filename") + 1]).toBe(join("/out", "seg_%05d.ts"));
    expect(args[args.indexOf("-i") + 1]).toBe("/in/source.webm");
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
  width: number;
  height: number;
  segmentsAtLeast: number;
}

function makeClips(dir: string): Clip[] {
  const clips: Clip[] = [];
  // Android Chrome style: WebM VP8 + Opus, landscape, 6 s.
  const webm = join(dir, "android.webm");
  const okWebm = ffmpeg([
    "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=6",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
    "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "600k", "-c:a", "libopus", "-shortest", "-f", "webm", webm,
  ]);
  expect(okWebm).toBe(true);
  clips.push({ name: "webm vp8/opus 6 s", mimeType: "video/webm;codecs=vp8,opus", file: webm, durationSec: 6, width: 640, height: 360, segmentsAtLeast: 2 });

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
    clips.push({ name: "fragmented mp4 h264/aac, rotate 90", mimeType: "video/mp4;codecs=avc1,mp4a.40.2", file: frag, durationSec: 6, width: 360, height: 640, segmentsAtLeast: 2 });
  } else {
    // ffmpeg older than 6 has no -display_rotation: test the fragmented MP4 without the tag.
    expect(ffmpeg(["-i", plain, "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", frag])).toBe(true);
    clips.push({ name: "fragmented mp4 h264/aac", mimeType: "video/mp4", file: frag, durationSec: 6, width: 640, height: 360, segmentsAtLeast: 2 });
  }

  // 1 s, 1080p, no audio track: scaled down to 1280x720, thumbnail from the first frame.
  const short = join(dir, "short.webm");
  expect(
    ffmpeg(["-f", "lavfi", "-i", "testsrc=size=1920x1080:rate=30:duration=1", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-f", "webm", short]),
  ).toBe(true);
  clips.push({ name: "webm 1 s 1080p without audio", mimeType: "video/webm", file: short, durationSec: 1, width: 1280, height: 720, segmentsAtLeast: 1 });
  return clips;
}

describe.skipIf(!HAVE_FFMPEG)("real ffmpeg end to end over HTTP", () => {
  it("record-style chunks -> upload -> finish -> HLS VOD + thumbnail, for WebM, fragmented MP4 and a short silent clip", async () => {
    const work = tempDir();
    const dataDir = join(work, "data");
    const vault = await Vault.open({ dataDir, transcoder: new FfmpegTranscoder({ timeoutMs: 120_000 }), minFreeBytes: 0, log: () => {} });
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
      const fin = await fetch(`${base}/api/recordings/${id}/finish`, { method: "POST", headers: { ...h, cookie, "content-type": "application/json" }, body: JSON.stringify({ totalChunks: chunks.length }) });
      expect(fin.status, clip.name).toBe(202);

      let view: Record<string, unknown> = {};
      const until = Date.now() + 60_000;
      while (Date.now() < until) {
        view = (await (await fetch(`${base}/api/recordings/${id}`, { headers: { cookie } })).json()) as Record<string, unknown>;
        if (view.state === "READY" || view.state === "FAILED") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(view.state, `${clip.name}: ${String(view.error)}`).toBe("READY");
      expect(Math.abs((view.durationSec as number) - clip.durationSec), clip.name).toBeLessThan(0.5);
      expect([view.width, view.height], clip.name).toEqual([clip.width, clip.height]);

      // READY is stored BEFORE the chunks and source are removed (see runJob), so wait for the job to end.
      await vault.idle();
      const dir = join(dataDir, "recordings", id);
      const playlist = parseVodPlaylist(readFileSync(join(dir, "hls", "index.m3u8"), "utf8"));
      expect(playlist.segments.length, clip.name).toBeGreaterThanOrEqual(clip.segmentsAtLeast);
      for (const s of playlist.segments) expect(existsSync(join(dir, "hls", s.uri)), s.uri).toBe(true);
      expect(readdirSync(dir).sort(), clip.name).toEqual(["hls", "thumb.jpg"]); // chunks and source removed
      const thumb = readFileSync(join(dir, "thumb.jpg"));
      expect(thumb.subarray(0, 2).equals(Buffer.from([0xff, 0xd8])), clip.name).toBe(true);

      // And back out through the media route, the way the player fetches it.
      const m3u8 = await fetch(`${base}/media/${id}/index.m3u8`, { headers: { cookie } });
      expect(m3u8.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
      expect(await m3u8.text()).toContain("#EXT-X-ENDLIST");
      const seg = await fetch(`${base}/media/${id}/seg_00000.ts`, { headers: { cookie, range: "bytes=0-187" } });
      expect(seg.status).toBe(206);
      const head = Buffer.from(await seg.arrayBuffer());
      expect(head.length).toBe(188);
      expect(head[0]).toBe(0x47); // MPEG-TS sync byte
    }
  });
});
