// Guest retention (PLAN 7.3, S6-10), one contract for both stores: the worker's hourly pass deletes guest accounts a
// day after they expired, in bounded batches, and leaves everything younger alone.
import { expect, it } from "vitest";
import type { ManualClock } from "@mirvo/core";
import type { System } from "../src/compose.js";
import { GUEST_SESSION_TTL_MS } from "../src/modules/identity/index.js";
import { RETENTION, WorkerRole } from "../src/worker.js";

const DAY = 24 * 60 * 60 * 1000;

export function guestRetentionContract(make: () => Promise<{ sys: System; clock: ManualClock }>): void {
  it("the hourly pass deletes guests a day after they expired; younger guests stay", async () => {
    const { sys, clock } = await make();
    await sys.identity.createGuest("eater", null);
    clock.advance(60_000);
    await sys.identity.createGuest("rider", null);
    const worker = new WorkerRole(sys, [], { consumerName: "retention", pollMs: 1000, sweepMs: 1000 });

    // both expired, the older one just short of a day ago: the pass keeps both
    clock.advance(GUEST_SESSION_TTL_MS + DAY - 60_000 - 1);
    await worker.prune();
    // a moment later the older one is past the line, the younger one is not
    clock.advance(2);
    await worker.prune();
    // what is left over that has expired at all: exactly the younger guest (0 or 2 would mean a wrong cut-off)
    expect(await sys.identity.pruneExpiredGuests(0, 100)).toBe(1);
  });

  it("a live guest is never deleted, and one pass deletes at most `limit`", async () => {
    const { sys, clock } = await make();
    for (let i = 0; i < 5; i++) await sys.identity.createGuest("courier", null);
    clock.advance(GUEST_SESSION_TTL_MS + RETENTION.guestMs + 1);
    const live = await sys.identity.createGuest("eater", null);
    expect(await sys.identity.pruneExpiredGuests(RETENTION.guestMs, 2)).toBe(2);
    expect(await sys.identity.pruneExpiredGuests(RETENTION.guestMs, 10)).toBe(3);
    expect(await sys.identity.pruneExpiredGuests(RETENTION.guestMs, 10)).toBe(0);
    expect((await sys.identity.authenticate(live.token))?.id).toBe(live.account.id);
  });
}
