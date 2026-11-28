/**
 * Stage 3: building a BlockList from many sources without stalling DNS.
 *
 * A real downloaded list is 100k+ domains; inserting all of them in one synchronous loop would freeze the event
 * loop (and so every DNS answer) for the whole build. buildBlockList() inserts in chunks and yields between them,
 * so queries keep being answered during a rebuild -- and they are answered against the OLD list, because the
 * new one is a brand-new BlockList object nobody can see until it is complete and the caller hands it to
 * SinkholeProxy.replaceLists() in one assignment. Never "clear the live list and refill it": a query landing
 * between chunks would see a half-built list (test/lists.test.ts proves this cannot happen).
 */
import { BlockList } from "./blocklist.js";

export interface BuildOptions {
  /** Domains inserted between yields. Default 5000. */
  chunkSize?: number;
  /** Test seam: how to yield between chunks. Default setImmediate. */
  yieldFn?: () => Promise<void>;
}

const defaultYield = (): Promise<void> => new Promise((r) => setImmediate(r));

export async function buildBlockList(domainGroups: Iterable<Iterable<string>>, opts: BuildOptions = {}): Promise<BlockList> {
  const chunk = opts.chunkSize ?? 5000;
  const yieldFn = opts.yieldFn ?? defaultYield;
  const list = new BlockList();
  let sinceYield = 0;
  for (const group of domainGroups) {
    for (const d of group) {
      list.add(d);
      if (++sinceYield >= chunk) {
        sinceYield = 0;
        await yieldFn();
      }
    }
  }
  return list;
}
