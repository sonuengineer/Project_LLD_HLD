// Module boundaries are enforced by a test, not by convention: code outside server/src/modules/<m>/ may import
// that module only through its index.ts. Platform code may not import any module.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

function moduleOf(file: string): string | null {
  const rel = relative(join(SRC, "modules"), file).split(sep);
  return rel[0] === ".." || rel.length < 2 ? null : rel[0]!;
}

describe("module boundaries", () => {
  const all = files(SRC);

  it("finds the modules", () => {
    expect(new Set(all.map(moduleOf).filter(Boolean))).toEqual(new Set(["catalog-cache", "dispatch", "food", "geo", "identity", "notifications", "ops", "payments", "pricing", "realtime", "rides", "search"]));
  });

  it("cross-module imports go through the target module's index.ts only", () => {
    const violations: string[] = [];
    for (const f of all) {
      const from = moduleOf(f);
      for (const m of readFileSync(f, "utf8").matchAll(/from\s+"(\.[^"]+)"/g)) {
        const target = resolve(dirname(f), m[1]!.replace(/\.js$/, ".ts"));
        const to = moduleOf(target);
        if (to === null || to === from) continue;
        if (relative(join(SRC, "modules", to), target) !== "index.ts") violations.push(`${relative(SRC, f)} -> ${m[1]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("platform code does not depend on any module", () => {
    const bad = all
      .filter((f) => relative(SRC, f).startsWith(`platform${sep}`))
      .filter((f) => /from\s+"[^"]*modules\//.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(bad).toEqual([]);
  });
});
