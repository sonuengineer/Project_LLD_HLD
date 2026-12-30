// Mutation check: applies one deliberate bug at a time, runs the test suite that covers the file, and records whether
// a test caught it. Same method as the other projects in this repo:
//   1. sha256 every source file a mutant may touch (packages/*/src, server/src, apps/*/src) first;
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
const SRC_DIRS = ["packages/core/src", "packages/sdk/src", "packages/ui/src", "server/src", "apps/food-web/src", "apps/ride-web/src", "apps/ops-web/src"];

const CORE = "packages/core/src/";
const SRV = "server/src/";
const APP = "apps/food-web/src/";
const RIDE = "apps/ride-web/src/";
const OPSW = "apps/ops-web/src/";

/** id, file (from the project root), find (exact, must occur once), replace, what it breaks. */
const MUTANTS = [
  // ---- order state machine
  ["C1", CORE + "order-state.ts", 'EATER_CANCEL: { from: ["PLACED", "AUTHORISED"]', 'EATER_CANCEL: { from: ["PLACED", "AUTHORISED", "ACCEPTED"]', "eater can cancel after the kitchen accepted"],
  ["C2", CORE + "order-state.ts", 'KITCHEN_ACCEPT: { from: ["AUTHORISED"]', 'KITCHEN_ACCEPT: { from: ["PLACED", "AUTHORISED"]', "kitchen can accept an unpaid order"],
  ["C3", CORE + "order-state.ts", 'if (rule.actor !== actor) return { ok: false, reason: "WRONG_ACTOR" };', "", "any actor may fire any event"],
  ["C4", CORE + "order-state.ts", '  CAPTURED: ["REFUNDED", "ATTENTION"],', '  CAPTURED: ["REFUNDED", "ATTENTION", "VOIDED"],', "a captured payment can be voided"],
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
  ["W1", SRV + "modules/food/workflow.ts", "now - cur.updatedAt >= this.timings.kitchenTimeoutMs", "now - cur.updatedAt > this.timings.kitchenTimeoutMs * 2", "kitchen timeout twice as long"],
  ["W2", SRV + "modules/payments/saga.ts", 'if (cur && (cur.paymentState === "NONE" || cur.paymentState === "PENDING") && !this.owner.awaitingAuth(cur)) {', "if (false) {", "a hold that lands after the eater cancelled is never released"],
  ["W3", SRV + "modules/payments/saga.ts", '      if (res.reason === "not_found") {\n        this.deps.log({ level: "error", msg: "payment unknown to the provider", saga: saga.id, ownerId: t.id, paymentId: t.paymentId });\n        return this.attention(t, saga, op, "payment unknown to the provider");\n      }\n', "", "a payment the provider does not know is retried as a normal refusal instead of raised at once"],
  ["W4", SRV + "modules/food/workflow.ts", '{ paymentState: "DECLINED", closeReason: "PAYMENT_DECLINED", ', '{ closeReason: "PAYMENT_DECLINED", ', "declined order keeps payment state NONE"],
  ["W5", SRV + "modules/food/workflow.ts", "if (this.deliveries && cur.courierId === null && COURIER_STATES.includes(cur.state)) {", "if (false) {", "a delivery job lost between two writes is never re-created"],
  // ---- gateway, identity
  ["G1", SRV + "platform/gateway.ts", "if (!roles.includes(req.account.role)) return next(", "if (false) return next(", "role checks off (an eater can run the kitchen console)"],
  ["G2", SRV + "modules/identity/store.ts", "if (!s || now >= s.expiresAt) return null;", "if (!s) return null;", "guest sessions never expire"],
  // ==== stage 2 ======================================================================================================
  // ---- geohash, geo index, routing
  ["GH1", CORE + "geo.ts", "    if (++bit === 5) {\n      out += BASE32[ch];", "    if (++bit === 4) {\n      out += BASE32[ch];", "geohash characters built from 4 bits"],
  ["GH2", CORE + "geo-index.ts", "if (found[q.k - 1]!.distanceM <= covered) break;", "break;", "nearest-k stops at the first ring with k hits (a closer one in the next ring is missed)"],
  ["GH3", CORE + "geo-index.ts", "if (d <= q.maxRadiusM) found.push(", "found.push(", "search radius ignored"],
  ["RO1", CORE + "routing.ts", "target.lat, target.lng) / mps);", "target.lat, target.lng) / mps * 3);", "A* heuristic overestimates (routes no longer shortest)"],
  ["RO2", CORE + "routing.ts", "      if (cost < best[e.to]!) {", "      if (best[e.to] === Infinity) {", "first path found to a node is kept even when a faster one turns up"],
  // ---- surge, fares, quote tokens
  ["SU1", CORE + "surge.ts", "if (supply === 0) return SURGE.max10;", "if (supply === 0) return SURGE.min10;", "demand with no cars at all prices at 1.0x"],
  ["SU2", CORE + "surge.ts", "Math.sign(gap) * Math.min(SURGE.maxStep10, half)", "Math.sign(gap) * half", "surge jumps more than 0.2x per recompute"],
  ["SU3", CORE + "surge.ts", "(demand - supply), supply), SURGE.min10, SURGE.max10)", "(demand - supply), supply), SURGE.min10, 99)", "surge target not capped at 2.5x"],
  ["SU4", SRV + "modules/pricing/surge-engine.ts", "Math.min(7500, ", "Math.min(750000, ", "busy delivery fee not capped"],
  ["FA1", CORE + "fare.ts", "computeFare(rule, ceilDiv(distanceM * 6, 5), ceilDiv(durationS * 3, 2), surge10)", "computeFare(rule, distanceM, durationS, surge10)", "the payment hold equals the estimate (no room for a longer route)"],
  ["FA2", CORE + "fare.ts", "return Math.min(upper, computeFare(rule, drivenM", "return Math.max(0, computeFare(rule, drivenM", "final fare not capped by the hold"],
  ["FA3", CORE + "fare.ts", "const surged = ceilDiv(ride * surge10, 10);", "const surged = ride;", "surge never applied to the fare"],
  ["FA4", CORE + "fare.ts", "return Math.floor((fare * 4) / 5);", "return Math.floor((fare * 9) / 10);", "driver share 90 percent instead of 80"],
  ["Q1", SRV + "modules/pricing/quote-token.ts", "if (now >= quote.exp) return", "if (now > quote.exp) return", "a quote is still valid at its expiry instant"],
  ["Q2", SRV + "modules/pricing/quote-token.ts", '    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "INVALID" };\n', "", "quote signature not checked (an edited price is accepted)"],
  // ---- trip state machine
  ["T1", CORE + "trip-state.ts", 'RIDER_CANCEL: { from: ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED"]', 'RIDER_CANCEL: { from: ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED", "ON_TRIP"]', "rider can cancel mid-trip"],
  ["T2", CORE + "trip-state.ts", 'END: { from: ["ON_TRIP"]', 'END: { from: ["ARRIVED", "ON_TRIP"]', "driver can end a trip that never started"],
  ["T3", CORE + "trip-state.ts", 'FEE_CANCEL_STATES: ReadonlySet<TripState> = new Set(["MATCHED", "ARRIVED"])', 'FEE_CANCEL_STATES: ReadonlySet<TripState> = new Set(["ARRIVED"])', "no cancellation fee while the driver is on the way"],
  ["T4", CORE + "trip-state.ts", 'if (rule.actor !== actor) return { ok: false, reason: "WRONG_ACTOR" };', "", "a rider can fire driver events"],
  // ---- dispatch: offers, assignment, presence
  ["DS1", SRV + "modules/dispatch/store-memory.ts", '    if (now >= o.expiresAt) return { ok: false, reason: "EXPIRED" };\n', "", "an expired offer can still be accepted"],
  ["DS2", SRV + "modules/dispatch/store-memory.ts", '    if (o.state !== "OFFERED") return { ok: false, reason: "GONE" };\n    if (now >= o.expiresAt) return { ok: false, reason: "EXPIRED" };\n    if (j.state !== "OFFERING" || j.offerId !== o.id) return { ok: false, reason: "GONE" };\n    if (w.state !== "OFFERED" || w.currentOfferId !== o.id) return { ok: false, reason: "GONE" };\n', '    if (now >= o.expiresAt) return { ok: false, reason: "EXPIRED" };\n', "accept checks only the deadline: a declined / cancelled offer or a reassigned job can be taken (the offer, job and worker checks back each other up, so they are mutated together)"],
  ["DS4", SRV + "modules/dispatch/store-memory.ts", "if (!w || w.state !== \"IDLE\" || w.version !== input.workerVersion || w.cooldownUntil > input.now) return null;", "if (!w || w.cooldownUntil > input.now) return null;", "an offer to a worker who is busy (double assignment)"],
  ["DS5", SRV + "modules/dispatch/dispatcher.ts", "const excluded = new Set(job.kind === \"ride\" ? job.excluded : []);", "const excluded = new Set<string>();", "a driver who declined a ride is offered it again"],
  ["DS6", SRV + "modules/dispatch/dispatcher.ts", "    if (job.notBefore > now) return;\n", "", "couriers offered a delivery long before the food is ready"],
  ["DS7", SRV + "modules/dispatch/dispatcher.ts", "if (job.giveUpAt !== null && now >= job.giveUpAt) {", "if (false) {", "a ride with no drivers searches forever"],
  ["DS8", SRV + "modules/dispatch/dispatcher.ts", "const done = await this.svc.store.expireOffer(o.id, now, now + DISPATCH.cooldownMs);", "const done = await this.svc.store.expireOffer(o.id, now, now);", "no cooldown after letting an offer expire"],
  ["DS9", SRV + "modules/dispatch/fleet.ts", "if (l.lastSeen > 0 && now - l.lastSeen >= DISPATCH.presenceTtlMs) {", "if (false) {", "a silent worker never goes offline (presence TTL ignored)"],
  ["DS10", SRV + "modules/dispatch/store-memory.ts", "if (j && j.notBefore > now) j.notBefore = now;", "", "food marked ready early still waits for the planned courier time"],
  ["DS11", SRV + "modules/dispatch/dispatcher.ts", "if (!w || w.state !== \"IDLE\" || w.cooldownUntil > now) continue;", "if (!w) continue;", "dispatcher picks a worker who is cooling down or busy (store check only)"],
  // ---- rides
  ["RS1", SRV + "modules/rides/store-memory.ts", "    if (existing !== undefined) return { ok: true, trip: copy(this.trips.get(existing)!), created: false };\n", "", "no (rider, key) backstop: a retried request books a second ride"],
  ["RS2", SRV + "modules/rides/store-memory.ts", '    if (active) return { ok: false, reason: "ACTIVE_TRIP", active: copy(active) };\n', "", "a rider can book a second ride while one is active"],
  ["RS3", SRV + "modules/rides/store-memory.ts", "if (!t || t.version !== input.expectedVersion || t.state !== input.from) return null;", "if (!t || t.state !== input.from) return null;", "trip transition ignores the version (lost update)"],
  ["RS4", SRV + "modules/rides/service.ts", 'if (!t || (t.riderId !== account.id && t.driverId !== account.id)) throw notFound("Trip");', 'if (!t) throw notFound("Trip");', "anyone can read any trip"],
  ["RS5", SRV + "modules/rides/service.ts", "cancelFee: FEE_CANCEL_STATES.has(x.state) ? Math.min(FARE_RULES[x.product].cancelFee, x.quotedUpper) : 0,", "cancelFee: FEE_CANCEL_STATES.has(x.state) ? FARE_RULES[x.product].cancelFee * 2 : 0,", "cancellation fee not the flat product fee (and not bounded by the hold)"],
  ["RS6", SRV + "modules/rides/service.ts", "const driven = start === undefined ? x.quotedDistanceM : Math.max(0, this.dispatch.fleet.odometer(driver.id) - start);", "const driven = x.quotedDistanceM;", "fare from the quoted distance, not the distance driven"],
  ["RS7", SRV + "modules/rides/service.ts", "return (t: Trip) => t.driverId === driver.id;", "return (_t: Trip) => true;", "another driver can arrive / start / end someone else's trip"],
  // ---- realtime
  ["RT1", SRV + "modules/realtime/index.ts", 'return (account.role === "driver" || account.role === "courier") && account.id === id;', 'return account.role === "driver" || account.role === "courier";', "a driver can follow another driver's offers"],
  ["RT2", SRV + "modules/realtime/index.ts", 'return account.role === "restaurant" && account.restaurantId === id;', 'return account.role === "restaurant";', "a kitchen can follow another kitchen's board"],
  ["RT3", SRV + "modules/realtime/server.ts", 'if (!WORKER_ROLES.has(c.account!.role)) return this.fail(c, "FORBIDDEN"', 'if (false) return this.fail(c, "FORBIDDEN"', "a rider can push fake locations"],
  ["RT4", "packages/sdk/src/realtime.ts", '        deliver(m.topic, { type: "resync", topic: m.topic });\n', "", "no resync once a topic is subscribed (a change before the subscription or while offline is missed)"],
  ["SM3", SRV + "simulator/simulator.ts", "    a.api = this.client(() => a.token);\n", "", "after a session ends the actor keeps calling with the old token: a new guest every few hundred ms, forever"],
  // ---- food (stage 2)
  ["F8", SRV + "modules/food/service.ts", "if (o && o.courierId === courier.id && (o.state === \"ACCEPTED\" || o.state === \"PREPARING\")) {", "if (false) {", "picking up food that is not ready gives no clear answer"],
  ["F9", SRV + "modules/food/service.ts", "    if (o.courierId === null) await this.dispatch.releaseJob(o.id);\n", "", "marking food ready does not release the courier search"],
  // ---- ride app
  ["A7", RIDE + "screens/rider/RideHomeScreen.tsx", "if (keyFor.current?.token !== o.token) keyFor.current = { token: o.token, key: newIdempotencyKey() };", "keyFor.current = { token: o.token, key: newIdempotencyKey() };", "a retried ride request gets a new idempotency key (two rides)"],
  ["A8", RIDE + "screens/rider/RideHomeScreen.tsx", 'if (isApiError(e, "QUOTE_EXPIRED") || isApiError(e, "QUOTE_INVALID")) {', "if (false) {", "an expired price is not re-quoted"],
  ["A9", RIDE + "components/RequireSession.tsx", 'return useSession("driver") ? <>{children}</> : <Navigate', 'return useSession("driver") || true ? <>{children}</> : <Navigate', "driver app opens without a session"],
  ["A10", RIDE + "screens/rider/TripScreen.tsx", 'const canCancel = ["REQUESTED", "SEARCHING", "MATCHED", "ARRIVED"].includes(t.state);', 'const canCancel = t.state !== "COMPLETED";', "cancel offered on a closed ride"],
  ["A11", RIDE + "screens/rider/TripScreen.tsx", "          feeApplies ? (", "          false ? (", "the cancellation fee is not stated before cancelling"],
  ["A12", APP + "screens/courier/CourierScreens.tsx", 'disabled={o.state !== "READY"}', "disabled={false}", "courier can tap Picked up before the food is ready"],


  ["A1", APP + "screens/CheckoutScreen.tsx", '[orderBody ? canonicalJson(orderBody) : ""]', "[orderBody]", "a new idempotency key on every render (a retry makes a second order)"],
  ["A2", APP + "components/RequireSession.tsx", 'return useSession("restaurant") ? <>{children}</> : <Navigate', 'return useSession("restaurant") || true ? <>{children}</> : <Navigate', "kitchen console opens without a session"],
  ["A3", APP + "lib/api.ts", "        if (res.status === 401 && role) clearSession(role);\n", "", "an expired session is never dropped"],
  ["A4", APP + "screens/OrderStatusScreen.tsx", '{(o!.state === "PLACED" || o!.state === "AUTHORISED") && (', "{(true) && (", "cancel offered after the kitchen accepted"],
  ["A5", APP + "lib/pricing.ts", 'if (e instanceof ApiError && e.code === "ITEM_UNAVAILABLE")', "if (false)", "sold-out dishes not flagged in the cart"],
  ["A6", APP + "screens/RestaurantScreen.tsx", "    if (cart && cart.restaurantId !== q.data!.restaurant.id) {", "    if (false) {", "a cart from another kitchen is replaced without asking"],
  // ==== stage 3 ======================================================================================================
  // ---- payment saga: never charge twice, resolve unknowns by lookup, compensations once
  ["SG1", SRV + "modules/payments/saga.ts", "    const key = paymentKeys.step(op, t.id, saga.round);", "    const key = paymentKeys.step(op, t.id, saga.round + saga.attempts);", "a retry after an unknown outcome uses a new key (a lost capture reply captures twice)"],
  ["SG2", SRV + "modules/payments/saga.ts", 'if (this.owner.awaitingAuth(t)) return this.authorise(t, saga); // same key: the provider dedupes', 'if (this.owner.awaitingAuth(t)) return this.applyDeclined(t, saga, null);', "an authorisation whose request was lost is declined instead of re-sent with the same key"],
  ["SG3", SRV + "modules/payments/saga.ts", "if (attempts >= SAGA_RETRY.maxDefiniteFailures) return this.attention(t, saga, op, res.reason, attempts);", "if (false) return this.attention(t, saga, op, res.reason, attempts);", "a capture refused for ever retries for ever (never raised for attention)"],
  ["SG4", SRV + "modules/payments/saga.ts", 'if (!saga || saga.state !== "ATTENTION" || saga.round !== round) return false;', 'if (!saga || saga.state !== "ATTENTION") return false;', "a stale / second ops replay resumes the saga again"],
  ["SG5", SRV + "modules/payments/saga.ts", 'if (saga.refundAmount !== null || t.paymentState === "REFUNDED") return "already";', 'if (t.paymentState === "REFUNDED") return "already";', "two ops refund requests both start a refund"],
  ["SG6", SRV + "modules/payments/saga.ts", 'if (this.now - since >= SAGA_RETRY.unknownGraceMs) {', "if (true) {", "an unknown authorisation is written off as never held before the grace window"],
  ["SG7", SRV + "modules/payments/saga.ts", '      case "VOIDED":\n        if (this.owner.awaitingAuth(t)) return', '      case "VOIDED":\n        if (false) return', "a hold voided at the provider before the order moved is not raised"],
  ["SG8", SRV + "modules/payments/saga.ts", '    const between = t.paymentState === "AUTHORISED";', "    const between = false;", "an authorised saga is closed DONE before the capture or void it still owes"],
  ["SG9", CORE + "saga.ts", "const step = Math.min(SAGA_RETRY.maxMs, SAGA_RETRY.baseMs * 2 ** Math.min(n - 1, 20));", "const step = SAGA_RETRY.baseMs * 2 ** Math.min(n - 1, 20);", "retry backoff not capped"],
  // ---- outbox, consumer inbox, DLQ
  ["OB1", SRV + "platform/outbox.ts", "    const batch = this.rows.filter((r) => r.publishedAt === null && !r.locked).slice(0, limit);", "    const batch = this.rows.filter((r) => !r.locked).slice(0, limit);", "the relay re-sends rows it already published"],
  ["OB2", SRV + "platform/outbox.ts", "      await publish(batch.map(({ locked: _l, ...r }) => structuredClone(r)));\n      for (const r of batch) r.publishedAt = now;", "      for (const r of batch) r.publishedAt = now;\n      await publish(batch.map(({ locked: _l, ...r }) => structuredClone(r)));", "rows marked published before the publish (a crash in between loses the event)"],
  ["IB1", SRV + "platform/consumer.ts", "    if (await this.deps.inbox.seen(this.group, ev.eventId)) {", "    if (false) {", "a redelivered event is handled twice (no inbox dedupe)"],
  ["IB2", SRV + "platform/consumer.ts", "    await this.deps.inbox.record(this.group, ev.eventId, this.deps.now());\n", "", "handled events are never recorded in the inbox"],
  ["DQ1", SRV + "platform/dlq.ts", "    if (!r || r.replayedAt !== null || r.discardedAt !== null) return false;\n    r.replayedAt = at;", "    if (!r) return false;\n    r.replayedAt = at;", "a DLQ entry can be replayed twice"],
  ["DQ2", SRV + "platform/consumer.ts", "      if (err instanceof PermanentError) {", "      if (false) {", "a poison message is retried instead of parked in the DLQ"],
  // ---- cache, rate limit, search, notifications, realtime
  ["CA1", SRV + "modules/catalog-cache/index.ts", "this.cache.delete(`menu:${restaurantId}`), ", "", "a menu change leaves the cached menu stale"],
  ["RL1", SRV + "platform/ratelimit.ts", "    if (this.tokens < 1) return false;\n", "", "the WebSocket message budget never runs out"],
  ["RL2", SRV + "platform/ratelimit.ts", "        if (d.allowed) return next();", "        return next();", "HTTP rate limit never answers 429"],
  ["SE1", CORE + "search.ts", "    if (best === 0) return null;", "    if (best === 0) continue;", "a result that matches only some of the query words is shown"],
  ["SE2", CORE + "search.ts", "  return score + (doc.isOpen ? 1 : 0) + ", "  return score + ", "closed kitchens rank like open ones"],
  ["NT1", SRV + "modules/notifications/index.ts", "    if (this.items.some((x) => x.recipient === i.recipient && x.dedupeKey === i.dedupeKey)) return false;\n", "", "a redelivered event shows the same notification twice"],
  ["NT2", SRV + "modules/realtime/index.ts", "        return id === inboxRecipient(account);", "        return true;", "anyone can follow another user's notification inbox"],
  ["PS1", "packages/ui/src/components/Payment.tsx", 'if (state === "ATTENTION" || progress?.saga === "ATTENTION") {', 'if (state === "ATTENTION") {', "a saga parked for attention is shown as a normal hold"],
  ["PS2", "packages/ui/src/components/Payment.tsx", "if (active && progress.attempts > 0 && progress.nextRetryAt !== null", "if (false && progress.attempts > 0 && progress.nextRetryAt !== null", "a payment being retried is not shown as retrying"],
  ["PS3", "packages/ui/src/components/Payment.tsx", 'if (progress?.refundRequested && active) return view("refunding"', 'if (false) return view("refunding"', "a refund in progress shows as Charged"],
  ["U1", "packages/ui/src/components/Form.tsx", "disabled={value >= max}", "disabled={value > max}", "stepper goes one above its max"],
  ["U2", "packages/ui/src/components/States.tsx", 'role="alert"', 'role="note"', "error state not announced"],
  // ---- stage 4: courier lost after pickup (S3-25), alerts, chaos twin, drills, ops console
  ["AL1", SRV + "modules/food/service.ts", '    if (o.state === "PICKED_UP") {\n      await this.store.setAttention(o.id, now, now);', '    if (false) {\n      await this.store.setAttention(o.id, now, now);', "a courier lost with the food is only a warning: no ATTENTION, no critical alert"],
  ["AL2", SRV + "modules/food/service.ts", "      await this.store.setAttention(o.id, now, now);\n", "", "the order is not flagged ATTENTION when the courier is lost after pickup"],
  ["AL3", SRV + "modules/food/service.ts", '    await this.alerts?.resolveFor("COURIER_LOST_AFTER_PICKUP", orderId, by, now);\n', "", "the critical alert stays open after the courier is back or delivered"],
  ["AL4", SRV + "modules/dispatch/dispatcher.ts", "      if (!this.svc.fleet.isOnline(workerId, now)) continue;", "      continue;", "a lost worker coming back is never reported"],
  ["AL5", SRV + "platform/alerts.ts", "    if (cur) return { alert: { ...cur }, created: false };\n", "", "the same alert is raised again on every sweep"],
  ["CH1", SRV + "chaos/settings.ts", "    if (this.settings.until !== null && this.now() >= this.settings.until) this.settings = { ...PASS };", "", "a chaos fault never reverts on its TTL"],
  ["CH2", SRV + "modules/payments/chaos.ts", 'if (v.act === "hold" || v.delayMs >= this.timeoutMs) {', 'if (v.act === "hold") {', "a delay past the call timeout is a slow success, not a timeout"],
  ["CH3", SRV + "modules/ops/routes.ts", "patch.ttlMs = b.ttlMs === undefined ? 60_000 :", "patch.ttlMs = b.ttlMs === undefined ? null :", "a manual chaos fault without a TTL stays on for ever"],
  ["DR1", SRV + "modules/ops/drills.ts", 'return s.sagasRetrying === 0 && s.paymentsPending === 0 && s.breaker !== "open";', 'return s.breaker !== "open";', "a payment drill is called recovered while payments are still unresolved"],
  ["DR2", SRV + "modules/ops/drills.ts", "s.workerStartedAt !== null && s.workerStartedAt >= run.startedAt && ", "", "worker-kill is called recovered before any worker restarted"],
  ["DR3", SRV + "modules/ops/drills.ts", "    this.cooldown = this.now() + cooldownMs;\n", "", "no cooldown between drills"],
  ["DR4", SRV + "modules/ops/drills.ts", 'if (begun === "busy") throw new DrillError("DRILL_BUSY", "Another drill is running");', "", "a second drill starts while one is running"],
  ["DR5", CORE + "ops.ts", "const PAYMENTS_RECOVER_MS = SAGA_RETRY.unknownGraceMs + 2 * SAGA_RETRY.maxMs;", "const PAYMENTS_RECOVER_MS = SAGA_RETRY.unknownGraceMs / 2;", "payment drills give up before the saga's own grace window is over"],
  ["RL3", SRV + "platform/ratelimit.ts", 'const who = req.path.startsWith("/ops/") ? `ops:${req.ip ?? "unknown"}` : req.account', "const who = req.account", "the simulator on the same IP locks the ops console out"],
  ["K1", CORE + "ops.ts", "    burnRate: badRatio / allowedRatio,", "    burnRate: badRatio,", "burn rate not relative to the error budget"],
  ["K2", CORE + "ops.ts", 'const gaveUp = recentTrips.filter((t) => t.state === "NO_DRIVERS");', "const gaveUp: Trip[] = [];", "match rate ignores trips that found no driver"],
  ["SM1", SRV + "simulator/control.ts", "patch.rate < SIM_RATE.min || ", "", "a negative simulator rate is accepted"],
  ["SM2", SRV + "simulator/simulator.ts", "    rider.busyUntil = this.now() + 5_000;\n  }\n\n  private runCancels", "  }\n\n  private runCancels", "a rider stays busy after the trip: the pool size caps the rides whatever the rate knob says"],
  // ---- guest caps (S6-9)
  ["GG1", SRV + "platform/guest-gate.ts", "    if (this.isExempt(addr)) return;\n", "", "exempt networks are counted like visitors: the simulator would lock the demo"],
  ["GG2", SRV + "platform/guest-gate.ts", 'const addr = ip ?? "unknown";', 'const addr = ip ?? "127.0.0.1";', "a request without an address is treated as exempt"],
  ["GG3", SRV + "platform/guest-gate.ts", "      if (!all.allowed) {", "      if (false) {", "no total cap: any number of visitors"],
  ["GG4", SRV + "modules/identity/routes.ts", "      const body = objectBody(req.body);", "      if (admit) await admit(req.ip);\n      const body = objectBody(req.body);", "invalid sign-ups use up the visitor's allowance"],
  // ---- guest retention (S6-10; named RT1-RT4 at first, which clashed with the realtime mutants)
  ["GR1", SRV + "worker.ts", "  guestMs: 24 * 3600_000,", "  guestMs: 0,", "guests are deleted the moment they expire, not a day later"],
  ["GR2", SRV + "worker.ts", "    const guests = await this.drain((n) => this.system.identity.pruneExpiredGuests(RETENTION.guestMs, n));", "    const guests = 0;", "the hourly pass never deletes guests"],
  ["GR3", SRV + "modules/identity/store.ts", "      if (n >= limit) break;\n", "", "one pass deletes more than its batch"],
  ["GR4", SRV + "modules/identity/store.ts", "a.expiresAt >= before) continue;", "a.expiresAt >= before + 120_000) continue;", "guests still inside the grace day are deleted"],
  // ---- platform retention (S6-13)
  ["RN1", SRV + "worker.ts", "      if (n < size) break;", "      break;", "one batch per table per pass: the consumer inbox grows faster than it is pruned"],
  ["RN2", SRV + "worker.ts", "  idempotencyMs: 2 * 24 * 3600_000,", "  idempotencyMs: 0,", "idempotency keys deleted at once: a retry places the order again"],
  ["RN3", SRV + "worker.ts", "  notificationMs: 7 * 24 * 3600_000,", "  notificationMs: 0,", "notifications vanish from the inbox at once"],
  ["RN4", SRV + "worker.ts", "export const PRUNE_MAX_BATCHES = 20;", "export const PRUNE_MAX_BATCHES = 1_000;", "a pass has no cap: one backlog holds the small Postgres busy for long"],
  ["RN5", SRV + "platform/idempotency.ts", ".sort((a, b) => a[1] - b[1]).slice(0, limit);", ".sort((a, b) => a[1] - b[1]);", "one idempotency DELETE ignores its batch size"],
  ["RN6", SRV + "platform/idempotency.ts", "    this.created.set(k, now);\n", "", "keys never learn when they were claimed and are never pruned"],
  ["RN7", SRV + "modules/notifications/index.ts", "this.items.filter((x) => x.createdAt < before)", "this.items.filter((x) => x.createdAt < before + 120_000)", "notifications still inside the week are deleted"],
  // ---- demo reset and sockets per address (S6-12)
  ["MR1", SRV + "modules/food/service.ts", "if (!s || (s.price === item.price && s.isAvailable === item.isAvailable)) continue;", "if (!s || s.price === item.price) continue;", "an item a kitchen marked sold out stays sold out after the reset"],
  ["MR2", SRV + "modules/food/service.ts", "      if (have.isOpen !== want.isOpen) {", "      if (false) {", "a restaurant a kitchen closed stays closed after the reset"],
  ["MR3", SRV + "modules/food/service.ts", "if (!s || (s.price === item.price && s.isAvailable === item.isAvailable)) continue;", "if (!s) continue;", "the reset rewrites every item every hour: every kitchen tab gets a version conflict"],
  ["WA1", SRV + "modules/realtime/server.ts", "(this.perAddress.get(address) ?? 0) >= this.opts.maxPerAddress", "(this.perAddress.get(address) ?? 0) > this.opts.maxPerAddress", "one socket more than the cap per address"],
  ["WA2", SRV + "modules/realtime/server.ts", "      if (n <= 0) this.perAddress.delete(c.address);\n      else this.perAddress.set(c.address, n);\n", "", "a closed tab never frees its slot: an address is locked out for good"],
  ["WA3", SRV + "modules/realtime/server.ts", "for (let i = 0; i < chain.length - 1; i++) if (!trust(chain[i]!, i)) return chain[i]!;", "if (chain.length > 1) return chain[1]!;", "the address is taken from X-Forwarded-For even when the peer is not a trusted proxy (a forged header gets new slots)"],
  ["OW1", OPSW + "lib/ops.ts", "if (res.status === 401 && token !== null && token === getToken()) setToken(null);", "if (false) setToken(null);", "a 401 no longer drops the ops token"],
  ["OW2", OPSW + "screens/SignInScreen.tsx", "await ops.whoami(token);", "", "sign-in stores a token without checking it"],
  ["OW3", OPSW + "screens/ActivityScreen.tsx", "{r.attentionSince !== null && (", "{r.attentionSince === null && (", "attention badge on the wrong orders"],
  ["OW4", OPSW + "screens/DrillsScreen.tsx", "disabled={!d.available || busy || cooling}", "disabled={busy || cooling}", "an unavailable drill can be started"],
  ["OW5", OPSW + "screens/DrillsScreen.tsx", " Try again in ${e.retryAfter} s.", "", "cooldown refusal does not say when to retry"],
  ["OW6", OPSW + "screens/DrillsScreen.tsx", "if (!Number.isInteger(t) || t < 1 || t > 600)", "if (!Number.isInteger(t) || t > 600)", "chaos accepts a zero TTL"],
  ["OW7", OPSW + "screens/OverviewScreen.tsx", "if (!w.online) continue;", "if (w.online) continue;", "map shows offline workers, hides online ones"],
  ["OW8", OPSW + "screens/QueuesScreen.tsx", "onClick={() => replay.mutate(d.id)}", 'onClick={() => replay.mutate("")}', "DLQ replay sends no id"],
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

const projectFor = (file) => (file.startsWith(APP) || file.startsWith(RIDE) || file.startsWith(OPSW) || file.startsWith("packages/ui/") ? "ui" : "unit");

function runSuite(project) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [vitest, "run", "--project", project, "--bail=1"], { cwd: root, encoding: "utf8", timeout: 400_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
  // the test that actually failed ("x" line); with --bail the FAIL lines also list files cancelled by the bail
  const failedTest = /^\s*\u00d7\s+(.*?)(\s+\d+ms)?$/m.exec(out);
  const failed = /^\s*FAIL\s+(.*)$/m.exec(out);
  const first = failedTest ? failedTest[1] : failed ? failed[1] : "";
  return { ok: r.status === 0, timedOut: r.error?.code === "ETIMEDOUT", ms: Date.now() - t0, firstFail: first.trim().slice(0, 140) };
}

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const only = args.find((a) => a.startsWith("--only="))?.slice(7).split(",");
const selected = MUTANTS.filter(([id]) => !only || only.includes(id));

const before = hashSrc();
let problems = 0;
// ids are how --only picks mutants and how PLAN cites them: each must be unique
const seen = new Set();
for (const [id] of MUTANTS) {
  if (seen.has(id)) {
    console.log(`${id}: id used twice`);
    problems++;
  }
  seen.add(id);
}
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
