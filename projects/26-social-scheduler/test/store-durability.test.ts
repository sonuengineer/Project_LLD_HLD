// Stage 3: the fsync-before-rename ORDER. A power cut cannot be simulated in a test, and reading the file back
// always "works" without fsync (the OS cache serves it), so the only observable property is the call order:
// the temp file's handle is synced before it is renamed over the real file. Wraps node:fs/promises to record it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const events: string[] = [];

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      return new Proxy(handle, {
        get(target, prop, receiver) {
          if (prop === "sync") {
            return async () => {
              events.push("sync");
              return target.sync();
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    rename: async (...args: Parameters<typeof real.rename>) => {
      events.push("rename");
      return real.rename(...args);
    },
  };
});

describe("JsonFileStore durability", () => {
  it("fsyncs the temp file before renaming it over the data file, on every save", async () => {
    const { JsonFileStore } = await import("../src/store.js");
    const store = new JsonFileStore(join(mkdtempSync(join(tmpdir(), "soc-durable-")), "s.json"));
    await store.save({ version: 1, posts: [] });
    await store.save({ version: 1, posts: [] });
    expect(events).toEqual(["sync", "rename", "sync", "rename"]);
    expect(await store.load()).toEqual({ version: 1, posts: [] });
  });
});
