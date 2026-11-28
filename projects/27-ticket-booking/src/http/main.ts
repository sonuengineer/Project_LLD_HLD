// npm start -- the HTTP API with one fresh, in-memory booking system. Configuration from the environment:
//   TICKETS_API_KEY        required, at least 16 characters: the user-facing service's key (never in the repo)
//   TICKETS_ADMIN_KEY      required, at least 16 characters, different: operator routes under /admin
//   PORT                   default 3000 (0 = any free port)
//   HOST                   default 127.0.0.1 (this machine only; nothing is exposed unless you change it)
//   SWEEP_INTERVAL_MS      default 60000: how often sweep() runs (reconcile unknown payments, abandon stale ones,
//                          look up / retry refunds)
//
// There is NO real payment provider in this project: the server uses FakePaymentProvider (approves every charge
// and refund, moves no money). There are no routes to create venues, screens or shows (the library's setup calls
// are not part of the user API), so the server starts with a small demo catalog: two shows, one 48 hours away
// (cancelling gets a full refund) and one 3 hours away (cancelling gets 50% under the default policy).
// Restarting loses everything. Ctrl+C shuts down cleanly.
import { TicketBookingSystem } from "../booking-system.js";
import { FakePaymentProvider } from "../fake-payments.js";
import { HOUR_MS } from "../refund-policy.js";
import { createApp, MIN_API_KEY_LENGTH } from "./app.js";
import { startServer } from "./server.js";
import { createSweeper } from "./sweeper.js";

const apiKey = process.env.TICKETS_API_KEY;
const adminKey = process.env.TICKETS_ADMIN_KEY;
if (!apiKey || apiKey.length < MIN_API_KEY_LENGTH || !adminKey || adminKey.length < MIN_API_KEY_LENGTH || apiKey === adminKey) {
  console.error(`Set TICKETS_API_KEY and TICKETS_ADMIN_KEY (each at least ${MIN_API_KEY_LENGTH} characters, different) to start the server.`);
  process.exit(1);
}
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
const sweepIntervalMs = Number(process.env.SWEEP_INTERVAL_MS ?? 60_000);

const system = new TicketBookingSystem({ payments: new FakePaymentProvider() });
const now = Date.now();
system.addVenue({ id: "city", name: "City Centre Cinema" });
system.addScreen({
  id: "audi-1",
  venueId: "city",
  name: "Audi 1",
  rows: [
    { row: "A", category: "RECLINER", seats: "SS..SS" },
    { row: "B", category: "PREMIUM", seats: "SSS..SSS" },
    { row: "C", category: "REGULAR", seats: "SSSS..SSSS" },
  ],
});
system.addShow({ id: "later", screenId: "audi-1", title: "Day after tomorrow", startsAt: now + 48 * HOUR_MS, pricesMinor: { RECLINER: 45000, PREMIUM: 30000, REGULAR: 18000 } });
system.addShow({ id: "tonight", screenId: "audi-1", title: "Tonight", startsAt: now + 3 * HOUR_MS, pricesMinor: { RECLINER: 45000, PREMIUM: 30000, REGULAR: 18000 } });

const sweeper = createSweeper(system, {
  onReport: (r) => {
    const did = r.payments.length + r.abandoned.length + r.refunds.length + r.needsAttention.length;
    if (did > 0) console.log("sweep:", JSON.stringify(r));
    if (r.needsAttention.length > 0) console.error(`ALERT: refunds need an operator: ${r.needsAttention.join(", ")}`);
  },
});
sweeper.start(sweepIntervalMs);

const running = await startServer(createApp({ system, apiKey, adminKey }), { port, host });
console.log(`ticket booking API on ${running.url} (sweep every ${sweepIntervalMs} ms; fake payments, no real money)`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal}: finishing requests in progress...`);
    sweeper.stop();
    running.close().then(
      () => process.exit(0),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}
