// Mutation check: applies one deliberate bug at a time, runs the test suite that covers the file, and records whether
// a test caught it. Same method as the other projects in this repo:
//   1. sha256 every source file a mutant may touch (packages/*/src, server/src, apps/food-web/src) first;
//   2. run the UNMUTATED suites and stop if one fails (a broken baseline would make every mutant look "caught");
//   3. for each mutant: the snippet must occur exactly once (else NOT_APPLIED), replace it, run the suite,
//      restore the file byte for byte in a finally;
//   4. sha256 the sources again and fail loudly if anything differs.
// Server and core mutants run the "unit" project (node, in-memory adapters); app and ui mutants run the "ui" project
// (screens against the real in-memory API). Postgres-only code is covered by `npm run test:int`, not here.
//
//   node scripts/mutate.mjs              all mutants
//   node scripts/mutate.mjs --check      only verify every snippet matches exactly once (no test runs)
//   node scripts/mutate.mjs --only=C1,S3 a subset
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const SRC_DIRS = ["packages/core/src", "packages/sdk/src", "packages/ui/src", "server/src", "apps/food-web/src"];

const CORE = "packages/core/src/";
const SRV = "server/src/";
const APP = "apps/food-web/src/";

/** id, file (from the project root), find (exact, must occur once), replace, what it breaks. */
const MUTANTS = [
  // ---- order state machine
  ["C1", CORE + "order-state.ts", 'EATER_CANCEL: { from: ["PLACED", "AUTHORISED"]', 'EATER_CANCEL: { from: ["PLACED", "AUTHORISED", "ACCEPTED"]', "eater can cancel after the kitchen accepted"],
  ["C2", CORE + "order-state.ts", 'KITCHEN_ACCEPT: { from: ["AUTHORISED"]', 'KITCHEN_ACCEPT: { from: ["PLACED", "AUTHORISED"]', "kitchen can accept an unpaid order"],
  ["C3", CORE + "order-state.ts", 'if (rule.actor !== actor) return { ok: false, reason: "WRONG_ACTOR" };', "", "any actor may fire any event"],
  ["C4", CORE + "order-state.ts", "  CAPTURED: [],", '  CAPTURED: ["VOIDED"],', "a captured payment can be voided"],
  ["C5", CORE + "order-state.ts", 'if ((state === "CANCELLED" || state === "REJECTED") && payment === "AUTHORISED") return "void";', 'if (state === "CANCELLED" && payment === "AUTHORISED") return "void";', "a rejected order keeps the payment hold"],
  // ---- cart pricing
  ["P1", CORE + "cart.ts", "if (chosen.length < group.min)", "if (chosen.length < 0)", "required option group may be skipped"],
  ["P2", CORE + "cart.ts", "if (chosen.length > group.max)", "if (chosen.length > group.max + 1)", "one option more than the group allows"],
  ["P3", CORE + "cart.ts", "if (used.size !== optionIds.length) return", "if (false) return", "an option of another item is silently ignored"],
  ["P4", CORE + "cart.ts", "line.quantity > CART_LIMITS.maxQuantity", "line.quantity > CART_LIMITS.maxQuantity + 1", "quantity cap off by one"],
  ["P5", CORE + "cart.ts", "const unitPrice = addMinor(item.price, ...opts.options.map((o) => o.priceDelta));", "const unitPrice = item.price;", "paid options are free"],
  ["P6", CORE + "cart.ts", "total: addMinor(subtotal, fees.deliveryFee, fees.busyFee),", "total: addMinor(subtotal, fees.busyFee),", "delivery fee left out of the total"],
  ["P7", CORE + "cart.ts", "if (lines.length > CART_LIMITS.maxLines)", "if (lines.length >= CART_LIMITS.maxLines)", "line cap off by one"],
  ["P8", CORE + "cart.ts", "if (unavailable.length > 0) return", "if (false) return", "sold-out dishes can be ordered"],
  // ---- money, delivery
  ["M1", CORE + "money.ts", 'if (typeof value !== "number" || !Number.isSafeInteger(value)) {', 'if (typeof value !== "number" || !Number.isFinite(value)) {', "fractional minor units (floats) accepted"],
  ["M2", CORE + "money.ts", "paise === 0 ? grouped : ", "", "whole rupees shown with .00"],
  ["M3", CORE + "money.ts", "while (rest.length > 2) {", "while (rest.length > 3) {", "thousands grouped the Western way, not lakh / crore"],
  ["D1", CORE + "delivery.ts", "const startedKm = Math.ceil(extra / 1000);", "const startedKm = Math.floor(extra / 1000);", "a started km is not charged"],
  ["D2", CORE + "delivery.ts", "return Math.min(DELIVERY_FEE.cap, DELIVERY_FEE.base + startedKm * DELIVERY_FEE.perKm);", "return DELIVERY_FEE.base + startedKm * DELIVERY_FEE.perKm;", "delivery fee has no cap"],
  // ---- idempotency (domain)
  ["I1", CORE + "idempotency.ts", 'return now - existing.claimedAt >= staleAfterMs ? "RETAKE" : "IN_PROGRESS";', 'return "IN_PROGRESS";', "a crashed request's key is never retaken"],
  ["I2", CORE + "idempotency.ts", '  if (existing.requestHash !== requestHash) return "MISMATCH";\n', "", "same key with a different body replays the first answer"],
  ["I3", CORE + "idempotency.ts", ".filter((k) => obj[k] !== undefined)\n    .sort();", ".filter((k) => obj[k] !== undefined);", "request hash depends on JSON key order"],
  ["I4", CORE + "idempotency.ts", "/^[A-Za-z0-9_-]{8,64}$/", "/^[A-Za-z0-9_-]{8,64}/", "key regex not anchored at the end (over-long keys accepted)"],
  // ---- idempotency (HTTP middleware + memory store)
  ["S1", SRV + "platform/idempotency.ts", "status >= 200 && status < 300 ? store.complete(account.id, key, token, status, body) : store.release(account.id, key, token)", "store.complete(account.id, key, token, status, body)", "a refused request (4xx) is stored and replayed forever"],
  ["S2", SRV + "platform/idempotency.ts", '          res.set("Idempotent-Replayed", "true");\n', "", "a replay is not marked as one"],
  ["S3", SRV + "platform/idempotency.ts", "const hash = requestHash(req.method, req.baseUrl + req.path, req.body);", "const hash = requestHash(req.method, req.baseUrl + req.path, null);", "body left out of the request hash"],
  ["S4", SRV + "platform/idempotency.ts", 'if (!r || r.state !== "IN_PROGRESS" || r.claimToken !== oldToken) return false;', "if (!r) return false;", "two callers can retake the same stale key"],
  ["S5", SRV + "platform/idempotency.ts", 'if (!r || r.state !== "IN_PROGRESS" || r.claimToken !== token) return false;\n    r.state = "DONE";', 'if (!r) return false;\n    r.state = "DONE";', "a superseded claimant overwrites the stored answer"],
  ["S6", SRV + "modules/food/store-memory.ts", "    if (existing !== undefined) return { order: copy(this.orders.get(existing)!), created: false };\n", "", "no (eater, key) backstop: a second insert with the same key makes a second order"],
  // ---- order writes: conditional updates
  ["S7", SRV + "modules/food/store-memory.ts", "if (!o || o.version !== input.expectedVersion || o.state !== input.from) return null;", "if (!o || o.state !== input.from) return null;", "transition ignores the version (lost update)"],
  ["S8", SRV + "modules/food/store-memory.ts", "    if (!o || o.version !== expectedVersion) return null;\n    o.version++;\n    o.updatedAt = at;", "    if (!o) return null;\n    o.version++;\n    o.updatedAt = at;", "payment update ignores the version"],
  // ---- food service
  ["F1", SRV + "modules/food/service.ts", '      if (!o || !visible(o)) throw notFound("Order");', '      if (!o) throw notFound("Order");', "another eater / kitchen can act on an order"],
  ["F2", SRV + "modules/food/service.ts", 'if (!restaurant.isOpen) throw conflict("RESTAURANT_CLOSED"', 'if (false) throw conflict("RESTAURANT_CLOSED"', "a closed kitchen takes orders"],
  ["F3", SRV + "modules/food/service.ts", "if (cart.total !== body.expectedTotal) {", "if (false) {", "order placed at a total the eater never saw"],
  ["F4", SRV + "modules/food/service.ts", 'if (!o || o.eaterId !== eater.id) throw notFound("Order");', 'if (!o) throw notFound("Order");', "an eater can read another eater's order"],
  ["F5", SRV + "modules/food/service.ts", "orders: orders.filter((o) => KITCHEN_VISIBLE_STATES.has(o.state)),", "orders,", "kitchen sees unpaid / failed orders"],
  ["F6", SRV + "modules/food/service.ts", "readyBy: this.clock.now() + prepMinutes * 60_000,", "readyBy: this.clock.now() + prepMinutes * 1000,", "ready-by time in seconds, not minutes"],
  ["F7", SRV + "modules/food/service.ts", 'if (!p || (cityId !== undefined && p.cityId !== cityId)) throw badRequest("BAD_PLACE"', 'if (!p) throw badRequest("BAD_PLACE"', "delivery to an address in another city"],
  // ---- workflow
  ["W1", SRV + "modules/food/workflow.ts", "now - o.updatedAt >= this.timings.kitchenTimeoutMs", "now - o.updatedAt > this.timings.kitchenTimeoutMs * 2", "kitchen timeout twice as long"],
  ["W2", SRV + "modules/food/workflow.ts", 'if (cur && cur.state !== "PLACED" && cur.paymentState === "NONE") {', "if (false) {", "a hold that lands after the eater cancelled is never released"],
  ["W3", SRV + "modules/food/workflow.ts", 'result === "NOT_FOUND" ? "ATTENTION" : op === "capture"', 'op === "capture"', "a payment the provider does not know is marked settled"],
  ["W4", SRV + "modules/food/workflow.ts", '{ paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED" }', '{ closeReason: "PAYMENT_DECLINED" }', "declined order keeps payment state NONE"],
  ["W5", SRV + "modules/food/workflow.ts", 'if (o.state === "READY" && now - o.updatedAt >= this.timings.pickupDelayMs) {', 'if (o.state === "READY") {', "courier picks up without the pickup delay"],
  // ---- gateway, identity
  ["G1", SRV + "platform/gateway.ts", "if (!roles.includes(req.account.role)) return next(", "if (false) return next(", "role checks off (an eater can run the kitchen console)"],
  ["G2", SRV + "modules/identity/store.ts", "if (!s || now >= s.expiresAt) return null;", "if (!s) return null;", "guest sessions never expire"],
  // ---- app (screens) and ui
  ["A1", APP + "screens/CheckoutScreen.tsx", '[orderBody ? canonicalJson(orderBody) : ""]', "[orderBody]", "a new idempotency key on every render (a retry makes a second order)"],
  ["A2", APP + "components/RequireSession.tsx", 'return useSession("restaurant") ? <>{children}</> : <Navigate', 'return useSession("restaurant") || true ? <>{children}</> : <Navigate', "kitchen console opens without a session"],
  ["A3", APP + "lib/api.ts", "        if (res.status === 401 && role) clearSession(role);\n", "", "an expired session is never dropped"],
  ["A4", APP + "screens/OrderStatusScreen.tsx", '{(o!.state === "PLACED" || o!.state === "AUTHORISED") && (', "{(true) && (", "cancel offered after the kitchen accepted"],
  ["A5", APP + "lib/pricing.ts", 'if (e instanceof ApiError && e.code === "ITEM_UNAVAILABLE")', "if (false)", "sold-out dishes not flagged in the cart"],
  ["A6", APP + "screens/RestaurantScreen.tsx", "    if (cart && cart.restaurantId !== q.data!.restaurant.id) {", "    if (false) {", "a cart from another kitchen is replaced without asking"],
  ["U1", "packages/ui/src/components/Form.tsx", "disabled={value >= max}", "disabled={value > max}", "stepper goes one above its max"],
  ["U2", "packages/ui/src/components/States.tsx", 'role="alert"', 'role="note"', "error state not announced"],
];

function files(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else out.push(p);
  }
  return out.sort();
}

function hashSrc() {
  const h = createHash("sha256");
  for (const d of SRC_DIRS) for (const f of files(join(root, d))) h.update(relative(root, f)).update("\0").update(readFileSync(f)).update("\0");
  return h.digest("hex");
}

function count(haystack, needle) {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) n++;
  return n;
}

const projectFor = (file) => (file.startsWith(APP) || file.startsWith("packages/ui/") ? "ui" : "unit");

function runSuite(project) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [vitest, "run", "--project", project, "--bail=1"], { cwd: root, encoding: "utf8", timeout: 400_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
  const failed = /^\s*FAIL\s+(.*)$/m.exec(out);
  return { ok: r.status === 0, timedOut: r.error?.code === "ETIMEDOUT", ms: Date.now() - t0, firstFail: failed ? failed[1].trim().slice(0, 140) : "" };
}

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const only = args.find((a) => a.startsWith("--only="))?.slice(7).split(",");
const selected = MUTANTS.filter(([id]) => !only || only.includes(id));

const before = hashSrc();
let problems = 0;
for (const [id, file, find] of selected) {
  const n = count(readFileSync(join(root, file), "utf8"), find);
  if (n !== 1) {
    console.log(`${id}: snippet occurs ${n} times in ${file}`);
    problems++;
  }
}
if (checkOnly) {
  console.log(problems === 0 ? `all ${selected.length} snippets match exactly once` : `${problems} snippet problem(s)`);
  process.exit(problems === 0 ? 0 : 1);
}

for (const p of [...new Set(selected.map(([, f]) => projectFor(f)))]) {
  console.log(`baseline (unmutated) run of "${p}"...`);
  const base = runSuite(p);
  if (!base.ok) {
    console.error(`BASELINE FAILS -- fix the suite first (${base.firstFail})`);
    process.exit(1);
  }
  console.log(`baseline passes (${(base.ms / 1000).toFixed(1)} s)`);
}
console.log("");

const results = [];
try {
  for (const [id, file, find, replace, what] of selected) {
    const path = join(root, file);
    const original = readFileSync(path);
    const text = original.toString("utf8");
    if (count(text, find) !== 1) {
      results.push({ id, what, status: "NOT_APPLIED" });
      console.log(`${id.padEnd(4)} NOT_APPLIED  ${what}`);
      continue;
    }
    try {
      writeFileSync(path, text.replace(find, () => replace));
      const r = runSuite(projectFor(file));
      const status = r.ok ? "SURVIVED" : r.timedOut ? "CAUGHT(timeout)" : "CAUGHT";
      results.push({ id, what, status, by: r.firstFail });
      console.log(`${id.padEnd(4)} ${status.padEnd(12)} ${what}${r.ok ? "" : `  <- ${r.firstFail}`}`);
    } finally {
      writeFileSync(path, original);
    }
  }
} finally {
  const after = hashSrc();
  if (after !== before) {
    console.error("\nSOURCE HASH CHANGED -- sources were NOT restored exactly!");
    process.exitCode = 2;
  } else {
    console.log(`\nsources restored exactly (sha256 ${after.slice(0, 16)}...)`);
  }
}

const caught = results.filter((r) => r.status.startsWith("CAUGHT")).length;
const survived = results.filter((r) => r.status === "SURVIVED");
const notApplied = results.filter((r) => r.status === "NOT_APPLIED");
console.log(`\n${results.length} mutants: ${caught} caught, ${survived.length} survived${survived.length ? ` (${survived.map((r) => r.id).join(", ")})` : ""}, ${notApplied.length} not applied`);
if (survived.length > 0 || notApplied.length > 0) process.exitCode ||= 1;
