// One contract for both Streams adapters (MemoryStreams in the unit run, RedisStreams in test:int): what the relay,
// the consumers and the DLQ rely on. `advance` moves time (memory: a manual clock; Redis: a real sleep), `ns`
// gives each test its own stream names.
import { describe, expect, it } from "vitest";
import type { Streams } from "../src/platform/streams.js";

export interface StreamsEnv {
  streams: Streams;
  advance(ms: number): Promise<void>;
  ns(name: string): string;
}

export function streamsContract(label: string, make: () => Promise<StreamsEnv>, idleMs = 60) {
  describe(`streams contract (${label})`, () => {
    it("a group sees every entry once, in order, across streams; ack removes it from pending", async () => {
      const { streams, ns } = await make();
      const a = ns("a");
      const b = ns("b");
      await streams.ensureGroup(a, "g");
      await streams.ensureGroup(a, "g"); // idempotent
      await streams.ensureGroup(b, "g");
      for (let i = 0; i < 5; i++) await streams.add(a, { n: String(i) });
      await streams.add(b, { n: "b0" });
      const first = await streams.readNew("g", "c1", [a, b], 3);
      const rest = await streams.readNew("g", "c2", [a, b], 100);
      const all = [...first, ...rest];
      expect(all.filter((e) => e.stream === a).map((e) => e.fields.n)).toEqual(["0", "1", "2", "3", "4"]);
      expect(all.filter((e) => e.stream === b).map((e) => e.fields.n)).toEqual(["b0"]);
      expect(all.every((e) => e.deliveries === 1)).toBe(true);
      expect(await streams.readNew("g", "c1", [a, b], 100)).toEqual([]);
      expect(await streams.pending(a, "g")).toBe(5);
      expect(await streams.ack(a, "g", all.filter((e) => e.stream === a).map((e) => e.id))).toBe(5);
      expect(await streams.pending(a, "g")).toBe(0);
      expect(await streams.ack(a, "g", [all[0]!.id])).toBe(0); // a second ack counts nothing
    });

    it("two groups each get every entry; lag counts what a group has not read", async () => {
      const { streams, ns } = await make();
      const s = ns("groups");
      await streams.ensureGroup(s, "g1");
      await streams.ensureGroup(s, "g2");
      await streams.add(s, { n: "1" });
      await streams.add(s, { n: "2" });
      expect(await streams.lag(s, "g1")).toBe(2);
      expect((await streams.readNew("g1", "c", [s], 10)).length).toBe(2);
      expect(await streams.lag(s, "g1")).toBe(0);
      expect(await streams.lag(s, "g2")).toBe(2);
      expect((await streams.readNew("g2", "c", [s], 10)).map((e) => e.fields.n)).toEqual(["1", "2"]);
    });

    it("an entry left unacknowledged is claimed by another consumer after the idle time, with its delivery count", async () => {
      const { streams, ns, advance } = await make();
      const s = ns("claim");
      await streams.ensureGroup(s, "g");
      await streams.add(s, { n: "x" });
      const [e] = await streams.readNew("g", "crashed", [s], 10);
      expect(await streams.claimIdle(s, "g", "other", idleMs, 10)).toEqual([]); // not idle yet
      await advance(idleMs + 20);
      const claimed = await streams.claimIdle(s, "g", "other", idleMs, 10);
      expect(claimed.map((c) => [c.id, c.fields.n, c.deliveries])).toEqual([[e!.id, "x", 2]]);
      await advance(idleMs + 20);
      expect((await streams.claimIdle(s, "g", "third", idleMs, 10))[0]!.deliveries).toBe(3);
      await streams.ack(s, "g", [e!.id]);
      await advance(idleMs + 20);
      expect(await streams.claimIdle(s, "g", "other", idleMs, 10)).toEqual([]);
    });

    it("range reads oldest first from an id; remove deletes entries; length counts them", async () => {
      const { streams, ns } = await make();
      const s = ns("range");
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push(await streams.add(s, { n: String(i) }));
      expect(await streams.length(s)).toBe(4);
      expect((await streams.range(s, 2)).map((e) => e.fields.n)).toEqual(["0", "1"]);
      expect((await streams.range(s, 10, ids[2])).map((e) => e.fields.n)).toEqual(["2", "3"]);
      expect(await streams.remove(s, [ids[1]!])).toBe(1);
      expect(await streams.length(s)).toBe(3);
      expect((await streams.range(s, 10)).map((e) => e.fields.n)).toEqual(["0", "2", "3"]);
    });

    it("a group created after entries were added starts at the beginning (nothing written before it is lost)", async () => {
      const { streams, ns } = await make();
      const s = ns("late");
      await streams.add(s, { n: "early" });
      await streams.ensureGroup(s, "late-group");
      expect((await streams.readNew("late-group", "c", [s], 10)).map((e) => e.fields.n)).toEqual(["early"]);
    });
  });
}
