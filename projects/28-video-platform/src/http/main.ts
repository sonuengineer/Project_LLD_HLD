// npm start -- the vault server. Configuration from the environment (see .env.example and src/config.ts). Ctrl+C
// or SIGTERM (docker stop) shuts down cleanly: finish requests in progress, abort a running transcode (that
// recording stays PROCESSING and is re-queued by the next start).
import { resolve } from "node:path";
import { hashPassword, OwnerAuth, parsePasswordHash } from "../auth.js";
import { ConfigError, loadConfig } from "../config.js";
import { commandWorks, FfmpegTranscoder } from "../ffmpeg.js";
import { FfmpegPhotoProcessor } from "../photo.js";
import { Vault } from "../vault.js";
import { createApp } from "./app.js";
import { startServer } from "./server.js";

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`config: ${error.message}`);
  process.exit(1);
}

const passwordHash = parsePasswordHash(config.ownerPasswordHash ?? (await hashPassword(config.ownerPassword!)));
delete process.env.OWNER_PASSWORD; // not needed any more; keep it out of anything that dumps the environment

for (const tool of [config.ffmpegPath, config.ffprobePath]) {
  if (!(await commandWorks(tool))) console.error(`WARNING: ${tool} does not run; recordings will fail to transcode until it is installed`);
}
// Lower the encoder's CPU priority where `nice` exists (Linux, the container): the web server and uploads stay
// responsive while ffmpeg uses every spare cycle. Windows has no `nice`; there it runs at normal priority.
const niceWorks = config.transcodeNice > 0 && process.platform !== "win32" && (await commandWorks("nice", ["-n", "1", config.ffmpegPath, "-version"]));
if (config.transcodeNice > 0 && !niceWorks) console.log("NOTE: `nice` not available; ffmpeg runs at normal priority");
if (!(await commandWorks(config.heifConvertPath, ["--version"]))) {
  console.error(`WARNING: ${config.heifConvertPath} does not run; HEIC/HEIF photos will fail to process (apt install libheif-examples)`);
}

const vault = await Vault.open({
  dataDir: resolve(config.dataDir),
  transcoder: new FfmpegTranscoder({
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
    timeout: { factor: config.transcodeTimeoutFactor, minMs: config.transcodeTimeoutMinMs, maxMs: config.transcodeTimeoutMs },
    ladder: config.ladder,
    threads: config.transcodeThreads,
    niceness: niceWorks ? config.transcodeNice : 0,
    limits: { maxSide: config.maxSourceSide, minSide: 64, maxDurationSec: config.maxDurationSec },
  }),
  photos: new FfmpegPhotoProcessor({
    ffmpegPath: config.ffmpegPath,
    ffprobePath: config.ffprobePath,
    heifConvertPath: config.heifConvertPath,
    niceness: niceWorks ? config.transcodeNice : 0,
    limits: { maxSide: 16384, maxMegapixels: config.maxPhotoMegapixels },
  }),
  maxChunkBytes: config.maxChunkBytes,
  maxChunks: config.maxChunks,
  maxRecordingBytes: config.maxRecordingBytes,
  minFreeBytes: config.minFreeBytes,
  concurrency: config.transcodeConcurrency,
  maxAttempts: config.transcodeRetries + 1,
  keepSource: config.keepSource,
  staleAfterMs: config.staleAfterMs,
});
vault.startSweeper(config.sweepIntervalMs);

const auth = new OwnerAuth({
  passwordHash,
  sessionTtlMs: config.sessionTtlMs,
  maxFailures: config.loginMaxFailures,
  lockMs: config.loginLockMs,
});

const app = createApp({ vault, auth, cookieSecure: config.cookieSecure, trustProxy: config.trustProxy });
const running = await startServer(app, { port: config.port, host: config.host });
console.log(`video vault on ${running.url} (data in ${resolve(config.dataDir)}; cookie Secure=${config.cookieSecure})`);
if (!config.cookieSecure) console.log("NOTE: COOKIE_SECURE=0 -- only for plain-http testing on this machine");

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: finishing requests in progress...`);
    running
      .close()
      .then(() => vault.close())
      .then(
        () => process.exit(0),
        (error) => {
          console.error(error);
          process.exit(1);
        },
      );
  });
}
