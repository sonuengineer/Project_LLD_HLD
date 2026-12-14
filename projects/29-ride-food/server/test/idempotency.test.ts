// Idempotency over real HTTP: randomized concurrent retries, plus the crash windows the middleware alone cannot
// cover (a claim left IN_PROGRESS by a dead request, a failed "mark DONE" after the order was written).
import { afterAll, describe, expect, it } from "vitest";
import { ManualClock, intBetween, pick, rng } from "@mirvo/core";
import { memorySystem } from "../src/compose.js";
import { FakePayments } from "../src/modules/payments/index.js";
import { IDEMPOTENCY_STALE_MS, MemoryIdempotencyStore, requestHash } from "../src/platform/idempotency.js";
import { CART, guest, startHttp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const quiet = () => undefined;

function setup(idempotency = new MemoryIdempotencyStore()) {
  const clock = new ManualClock(T0);
  const sys = memorySystem({ clock, payments: new FakePayments(), log: quiet, seed: 3 });
  return { clock, sys: { ...sys, idempotency } };
}

const seen = new Map<string, number>();
const bump = (k: string) => seen.set(k, (seen.get(k) ?? 0) + 1);

describe("idempotency, randomized concurrent retries over HTTP", () => {
  for (const seed of [5, 17, 2026]) {
    it(`seed ${seed}: one order per (eater, key); replays identical; 422 only for a different body`, async () => {
      const rand = rng(seed);
      const { sys } = setup();
      // Give the order write real latency (as a database has), so concurrent duplicates overlap the first
      // request's claim instead of running one after another.
      const insert = sys.foodStore.insertOrder.bind(sys.foodStore);
      sys.foodStore.insertOrder = async (o) => {
        await new Promise((r) => setTimeout(r, intBetween(rand, 1, 8)));
        return insert(o);
      };
      const h = await startHttp(sys);
      try {
        const eaters = [await guest(h, "eater"), await guest(h, "eater"), await guest(h, "eater")];
        const priced = (await h.req("POST", "/carts/price", { token: eaters[0]!.token, body: CART })).json;
        // two different bodies: the normal cart, and the same cart paid with the declined demo card
        const bodies = [
          { ...CART, expectedTotal: priced.total, paymentMethod: "demo_card" },
          { ...CART, expectedTotal: priced.total, paymentMethod: "demo_card_declined" },
        ];
        const keys = ["key-alpha-1", "key-bravo-2", "key-charlie-3", "key-delta-4"];
        // (eater, key) -> the body index and order id of the first success
        const first = new Map<string, { body: number; id: string }>();

        for (let step = 0; step < 40; step++) {
          const batch = Array.from({ length: intBetween(rand, 1, 5) }, () => ({ e: intBetween(rand, 0, 2), k: pick(rand, keys), b: rand() < 0.8 ? 0 : 1 }));
          const results = await Promise.all(
            batch.map((x) => h.req("POST", "/orders", { token: eaters[x.e]!.token, headers: { "Idempotency-Key": x.k }, body: bodies[x.b] })),
          );
          // settle the batch in order: a 202 fixes (eater, key) -> body; later answers must agree with it
          results.forEach((r, i) => {
            const x = batch[i]!;
            const id = `${x.e}/${x.k}`;
            const known = first.get(id);
            if (r.status === 202) {
              bump(r.headers.get("Idempotent-Replayed") ? "replayed" : "created");
              if (known) {
                expect(r.json.id).toBe(known.id);
                expect(known.body).toBe(x.b);
              } else {
                first.set(id, { body: x.b, id: r.json.id });
              }
            } else if (r.status === 422) {
              bump("mismatch");
              expect(r.json.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
            } else {
              bump("in progress");
              expect(r.status).toBe(409);
              expect(r.json.error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
            }
          });
          // a 422 must mean the key is bound to the OTHER body
          results.forEach((r, i) => {
            const x = batch[i]!;
            if (r.status === 422) expect(first.get(`${x.e}/${x.k}`)?.body).not.toBe(x.b);
          });
        }
        for (let e = 0; e < 3; e++) {
          const orders = (await h.req("GET", "/orders", { token: eaters[e]!.token })).json.items as { id: string; idempotencyKey: string }[];
          const mine = [...first.entries()].filter(([k]) => k.startsWith(`${e}/`));
          expect(orders.map((o) => o.id).sort()).toEqual(mine.map(([, v]) => v.id).sort());
          expect(new Set(orders.map((o) => o.idempotencyKey)).size).toBe(orders.length);
        }
      } finally {
        await h.close();
      }
    });
  }

  afterAll(() => {
    for (const k of ["created", "replayed", "mismatch", "in progress"]) expect(seen.get(k) ?? 0, k).toBeGreaterThan(0);
  });
});

describe("idempotency crash windows", () => {
  it("a claim left IN_PROGRESS by a dead request blocks retries until it is stale, then is retaken", async () => {
    const store = new MemoryIdempotencyStore();
    const { clock, sys } = setup(store);
    const h = await startHttp(sys);
    try {
      const g = await guest(h, "eater");
      const total = (await h.req("POST", "/carts/price", { token: g.token, body: CART })).json.total;
      const body = { ...CART, expectedTotal: total, paymentMethod: "demo_card" };
      // the "dead" request: claimed, never finished
      await store.claim(g.id, "dead-request-key", requestHash("POST", "/api/v1/orders", body), "dead-token", clock.now());
      const blocked = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "dead-request-key" }, body });
      expect(blocked.status).toBe(409);
      clock.advance(IDEMPOTENCY_STALE_MS - 1);
      expect((await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "dead-request-key" }, body })).status).toBe(409);
      clock.advance(1);
      const retaken = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "dead-request-key" }, body });
      expect(retaken.status).toBe(202);
      // the dead request can no longer complete or release the key
      expect(await store.complete(g.id, "dead-request-key", "dead-token", 202, {})).toBe(false);
      await store.release(g.id, "dead-request-key", "dead-token");
      const replay = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "dead-request-key" }, body });
      expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
      expect(replay.json.id).toBe(retaken.json.id);
    } finally {
      await h.close();
    }
  });

  it("order written but 'mark DONE' failed: the retry after the stale window returns the SAME order (unique key on orders)", async () => {
    class FlakyStore extends MemoryIdempotencyStore {
      failComplete = true;
      override async complete(a: string, k: string, t: string, s: number, b: unknown) {
        if (this.failComplete) throw new Error("connection reset");
        return super.complete(a, k, t, s, b);
      }
    }
    const store = new FlakyStore();
    const { clock, sys } = setup(store);
    const h = await startHttp(sys);
    try {
      const g = await guest(h, "eater");
      const total = (await h.req("POST", "/carts/price", { token: g.token, body: CART })).json.total;
      const body = { ...CART, expectedTotal: total, paymentMethod: "demo_card" };
      const first = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "flaky-store-key" }, body });
      expect(first.status).toBe(202); // the response still goes out
      store.failComplete = false;
      clock.advance(IDEMPOTENCY_STALE_MS);
      const retry = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "flaky-store-key" }, body });
      expect(retry.status).toBe(202);
      expect(retry.json.id).toBe(first.json.id);
      expect((await h.req("GET", "/orders", { token: g.token })).json.items).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("a 4xx answer releases the key; a 2xx answer is stored", async () => {
    const store = new MemoryIdempotencyStore();
    const { sys } = setup(store);
    const h = await startHttp(sys);
    try {
      const g = await guest(h, "eater");
      const bad = await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "released-key-1" }, body: { ...CART, items: [] } });
      expect(bad.status).toBe(400);
      expect(await store.get(g.id, "released-key-1")).toBeUndefined();
      const total = (await h.req("POST", "/carts/price", { token: g.token, body: CART })).json.total;
      await h.req("POST", "/orders", { token: g.token, headers: { "Idempotency-Key": "released-key-1" }, body: { ...CART, expectedTotal: total, paymentMethod: "demo_card" } });
      expect(await store.get(g.id, "released-key-1")).toMatchObject({ state: "DONE", responseStatus: 202 });
    } finally {
      await h.close();
    }
  });

  it("the request hash ignores JSON key order but not values", () => {
    expect(requestHash("POST", "/x", { a: 1, b: [1, 2] })).toBe(requestHash("POST", "/x", { b: [1, 2], a: 1 }));
    expect(requestHash("POST", "/x", { a: 1 })).not.toBe(requestHash("POST", "/x", { a: 2 }));
    expect(requestHash("POST", "/x", { a: 1 })).not.toBe(requestHash("POST", "/y", { a: 1 }));
  });
});
