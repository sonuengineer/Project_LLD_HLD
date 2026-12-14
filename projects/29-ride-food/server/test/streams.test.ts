import { ManualClock } from "@mirvo/core";
import { MemoryStreams } from "../src/platform/streams.js";
import { streamsContract } from "./streams-contract.js";

streamsContract("memory", async () => {
  const clock = new ManualClock(Date.UTC(2026, 11, 15));
  let n = 0;
  return { streams: new MemoryStreams(() => clock.now()), advance: async (ms) => clock.advance(ms), ns: (name) => `t${++n}:${name}` };
});
