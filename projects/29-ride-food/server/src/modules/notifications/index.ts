// Notifications (stage 3): the "notify" consumer turns order and trip events into in-app inbox items, using the
// repo's 21-notification library for the catalogue (types, templates, rendering) and the per-notification
// idempotency rule. 21's own queue is in-memory and synchronous (its R4), so durability comes from our side: the
// event stays pending in the stream until the inbox row is committed, and the row is unique per
// (recipient, dedupe key), so a redelivered or replayed event never shows twice.
import { randomUUID } from "node:crypto";
import { Router } from "express";
import { NotificationCatalog, Notifier, PreferenceStore, decodeCursor, encodeCursor, type ChannelSender, type OutboundMessage, type SendResult } from "notification-system/dist/index.js";
import { CircuitBreaker, TimeoutPolicy, wrap } from "resilience-kit";
import type { Clock, InboxItemView, InboxPageView, Order, Trip } from "@mirvo/core";
import type { Bus } from "../../platform/bus.js";
import type { Pool } from "../../platform/db.js";
import { accountOf, ah } from "../../platform/gateway.js";
import { badRequest, notFound } from "../../platform/errors.js";
import { int, objectBody } from "../../platform/validate.js";
import type { DomainEvent } from "../../platform/events.js";
import { inboxRecipient } from "../realtime/index.js";
import { formatMinor as money } from "@mirvo/core";

export const INBOX_PAGE = 20;

// ---- the inbox store ---------------------------------------------------------------------------------------

export interface NewInboxItem {
  recipient: string;
  dedupeKey: string;
  typeId: string;
  title: string | null;
  body: string;
  link: string | null;
  createdAt: number;
}

export interface InboxStore {
  /** Inserts unless (recipient, dedupeKey) exists. True when inserted. */
  add(item: NewInboxItem): Promise<boolean>;
  page(recipient: string, beforeSeq: number | null, limit: number): Promise<{ items: (InboxItemView & { seq: number })[]; unread: number }>;
  markRead(recipient: string, id: string, at: number): Promise<boolean>;
  markAllRead(recipient: string, upTo: number, at: number): Promise<number>;
  /** Retention: deletes at most `limit` items created before `before`, oldest first. Returns how many. */
  prune(before: number, limit: number): Promise<number>;
}

interface MemItem extends InboxItemView {
  seq: number;
  recipient: string;
  dedupeKey: string;
}

export class MemoryInboxStore implements InboxStore {
  private readonly items: MemItem[] = [];
  private seq = 0;
  constructor(private readonly maxPerRecipient = 200) {}

  async add(i: NewInboxItem) {
    if (this.items.some((x) => x.recipient === i.recipient && x.dedupeKey === i.dedupeKey)) return false;
    this.items.push({ id: randomUUID(), seq: ++this.seq, recipient: i.recipient, dedupeKey: i.dedupeKey, typeId: i.typeId, title: i.title, body: i.body, link: i.link, createdAt: i.createdAt, readAt: null });
    const mine = this.items.filter((x) => x.recipient === i.recipient);
    if (mine.length > this.maxPerRecipient) this.items.splice(this.items.indexOf(mine[0]!), 1);
    return true;
  }
  async page(recipient: string, beforeSeq: number | null, limit: number) {
    const mine = this.items.filter((x) => x.recipient === recipient).sort((a, b) => b.seq - a.seq);
    const items = mine
      .filter((x) => beforeSeq === null || x.seq < beforeSeq)
      .slice(0, limit)
      .map(({ recipient: _r, dedupeKey: _d, ...v }) => ({ ...v }));
    return { items, unread: mine.filter((x) => x.readAt === null).length };
  }
  async markRead(recipient: string, id: string, at: number) {
    const x = this.items.find((i) => i.id === id && i.recipient === recipient);
    if (!x) return false;
    x.readAt ??= at;
    return true;
  }
  async markAllRead(recipient: string, upTo: number, at: number) {
    let n = 0;
    for (const x of this.items) if (x.recipient === recipient && x.readAt === null && x.createdAt <= upTo) (x.readAt = at), n++;
    return n;
  }
  async prune(before: number, limit: number) {
    const old = new Set(this.items.filter((x) => x.createdAt < before).sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq).slice(0, limit));
    for (let i = this.items.length - 1; i >= 0; i--) if (old.has(this.items[i]!)) this.items.splice(i, 1);
    return old.size;
  }
}

interface Row {
  id: string;
  seq: string;
  type_id: string;
  title: string | null;
  body: string;
  link: string | null;
  created_at: Date;
  read_at: Date | null;
}

export class PgInboxStore implements InboxStore {
  constructor(private readonly pool: Pool) {}
  async add(i: NewInboxItem) {
    const r = await this.pool.query(
      `INSERT INTO notifications.inbox (id, recipient, dedupe_key, type_id, title, body, link, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (recipient, dedupe_key) DO NOTHING`,
      [randomUUID(), i.recipient, i.dedupeKey, i.typeId, i.title, i.body, i.link, new Date(i.createdAt)],
    );
    return (r.rowCount ?? 0) > 0;
  }
  async page(recipient: string, beforeSeq: number | null, limit: number) {
    const r = await this.pool.query<Row>(
      `SELECT id, seq, type_id, title, body, link, created_at, read_at FROM notifications.inbox
       WHERE recipient = $1 AND ($2::bigint IS NULL OR seq < $2) ORDER BY seq DESC LIMIT $3`,
      [recipient, beforeSeq, limit],
    );
    const u = await this.pool.query<{ n: string }>("SELECT count(*) AS n FROM notifications.inbox WHERE recipient = $1 AND read_at IS NULL", [recipient]);
    return {
      items: r.rows.map((x) => ({ id: x.id, seq: Number(x.seq), typeId: x.type_id, title: x.title, body: x.body, link: x.link, createdAt: x.created_at.getTime(), readAt: x.read_at ? x.read_at.getTime() : null })),
      unread: Number(u.rows[0]!.n),
    };
  }
  async markRead(recipient: string, id: string, at: number) {
    const r = await this.pool.query("UPDATE notifications.inbox SET read_at = COALESCE(read_at, $3) WHERE id = $1 AND recipient = $2", [id, recipient, new Date(at)]);
    return (r.rowCount ?? 0) > 0;
  }
  async markAllRead(recipient: string, upTo: number, at: number) {
    const r = await this.pool.query("UPDATE notifications.inbox SET read_at = $3 WHERE recipient = $1 AND read_at IS NULL AND created_at <= $2", [recipient, new Date(upTo), new Date(at)]);
    return r.rowCount ?? 0;
  }
  async prune(before: number, limit: number) {
    // a bounded batch, oldest first, through inbox_created (migration 012)
    const r = await this.pool.query(
      `DELETE FROM notifications.inbox WHERE id IN (
         SELECT id FROM notifications.inbox WHERE created_at < $1 ORDER BY created_at LIMIT $2)`,
      [new Date(before), limit],
    );
    return r.rowCount ?? 0;
  }
}

// ---- the catalogue (21-notification) -----------------------------------------------------------------------

interface Rule {
  typeId: string;
  title: string;
  body: string;
}

const ORDER_RULES: Record<string, Rule> = {
  "order.authorised": { typeId: "order.confirmed", title: "Order confirmed", body: "{{restaurant}} has your order ({{total}}). We will tell you when they start." },
  "order.accepted": { typeId: "order.accepted", title: "Kitchen accepted", body: "{{restaurant}} is preparing your order." },
  "order.ready": { typeId: "order.ready", title: "Food is ready", body: "Your order from {{restaurant}} is ready for pickup by the courier." },
  "order.picked_up": { typeId: "order.picked_up", title: "On the way", body: "{{courier}} picked up your order from {{restaurant}}." },
  "order.delivered": { typeId: "order.delivered", title: "Delivered", body: "Your order from {{restaurant}} was delivered. Enjoy!" },
  "order.cancelled": { typeId: "order.cancelled", title: "Order cancelled", body: "{{reason}}" },
  "order.rejected": { typeId: "order.rejected", title: "Order not accepted", body: "{{restaurant}} could not take your order. The hold on your card is released." },
  "order.payment_failed": { typeId: "order.payment_failed", title: "Payment declined", body: "Your card was declined for the order from {{restaurant}}. Nothing was charged." },
  "order.payment.refunded": { typeId: "order.refunded", title: "Refunded", body: "{{total}} for your order from {{restaurant}} was refunded to your card." },
  "order.payment.attention": { typeId: "order.payment_attention", title: "Payment being checked", body: "We are checking the payment for your order from {{restaurant}}. You will not be charged twice." },
  "order.courier_assigned": { typeId: "courier.assigned", title: "Courier assigned", body: "{{courier}} will bring your order from {{restaurant}}." },
};

const KITCHEN_RULES: Record<string, Rule> = {
  "order.authorised": { typeId: "kitchen.new_order", title: "New order", body: "New order ({{total}}) -- accept it within 90 seconds." },
};

const TRIP_RULES: Record<string, Rule> = {
  "trip.matched": { typeId: "trip.matched", title: "Driver on the way", body: "{{driver}} accepted your ride and is coming to {{pickup}}." },
  "trip.arrived": { typeId: "trip.arrived", title: "Driver arrived", body: "{{driver}} is waiting at {{pickup}}." },
  "trip.completed": { typeId: "trip.completed", title: "Trip completed", body: "You arrived at {{dropoff}}. Fare {{fare}}." },
  "trip.cancelled": { typeId: "trip.cancelled", title: "Ride cancelled", body: "{{reason}}" },
  "trip.no_drivers": { typeId: "trip.no_drivers", title: "No drivers nearby", body: "Nobody was free near {{pickup}}. The hold on your card is released." },
  "trip.payment_failed": { typeId: "trip.payment_failed", title: "Payment declined", body: "Your card was declined, so the ride was not booked. Nothing was charged." },
  "trip.payment.refunded": { typeId: "trip.refunded", title: "Refunded", body: "{{fare}} for your ride to {{dropoff}} was refunded to your card." },
  "trip.payment.attention": { typeId: "trip.payment_attention", title: "Payment being checked", body: "We are checking the payment for your ride. You will not be charged twice." },
};

export function buildCatalog(): NotificationCatalog {
  const c = new NotificationCatalog();
  const seen = new Set<string>();
  for (const rule of [...Object.values(ORDER_RULES), ...Object.values(KITCHEN_RULES), ...Object.values(TRIP_RULES)]) {
    if (seen.has(rule.typeId)) continue;
    seen.add(rule.typeId);
    c.register({ id: rule.typeId, category: "transactional", channels: ["in_app"], mode: "all", templates: { in_app: { subject: rule.title, body: rule.body } } });
  }
  return c;
}

// ---- the consumer ------------------------------------------------------------------------------------------

/** 21's in_app sender writing to our durable inbox. Returns failed (retryable) on a database error. */
class DurableInboxSender implements ChannelSender {
  readonly channel = "in_app" as const;
  constructor(
    private readonly store: InboxStore,
    private readonly meta: { typeId: string; link: string | null; createdAt: number },
    private readonly onAdded: (recipient: string) => void,
    private readonly guard: ReturnType<typeof wrap>,
  ) {}
  async send(m: OutboundMessage): Promise<SendResult> {
    try {
      const added = (await this.guard.execute(() =>
        this.store.add({ recipient: m.to, dedupeKey: m.idempotencyKey, typeId: this.meta.typeId, title: m.subject ?? null, body: m.body, link: this.meta.link, createdAt: this.meta.createdAt }),
      )) as boolean;
      if (added) this.onAdded(m.to);
      return { status: "sent", providerId: m.idempotencyKey };
    } catch (e) {
      return { status: "failed", retryable: true, reason: (e as Error).message };
    }
  }
}

export interface NotificationDeps {
  store: InboxStore;
  bus: Bus;
  clock: Clock;
  getOrder: (id: string) => Promise<Order | null>;
  getTrip: (id: string) => Promise<Trip | null>;
}

export class NotificationService {
  private readonly catalog = buildCatalog();
  private readonly preferences = new PreferenceStore();
  private readonly guard = wrap(new CircuitBreaker({ name: "inbox-breaker", windowSize: 20, minimumCalls: 10, openMs: 5000 }), new TimeoutPolicy({ name: "inbox-timeout", ms: 3000 }));

  constructor(private readonly deps: NotificationDeps) {}

  private async send(e: DomainEvent, rule: Rule, recipient: string, data: Record<string, unknown>, link: string | null): Promise<void> {
    const sender = new DurableInboxSender(
      this.deps.store,
      { typeId: rule.typeId, link, createdAt: e.createdAt },
      (to) => this.deps.bus.publish(`inbox:${to}`, { type: "changed", topic: `inbox:${to}`, kind: "inbox", id: to }),
      this.guard,
    );
    // A Notifier per notification: its idempotency map is per process and unbounded, ours is the inbox's unique key.
    const notifier = new Notifier({
      catalog: this.catalog,
      users: { get: (userId: string) => ({ userId }) },
      preferences: this.preferences,
      senders: [sender],
      clock: { now: () => this.deps.clock.now() },
      newId: () => `n-${e.eventId}-${rule.typeId}`,
    });
    const rec = await notifier.notify({ typeId: rule.typeId, userId: recipient, data, idempotencyKey: `${e.eventId}:${rule.typeId}` });
    const failed = rec.deliveries.find((d) => d.status !== "sent" && d.status !== "skipped");
    // leave the event pending: the stream redelivers it, the unique key makes the retry harmless
    if (failed) throw new Error(`inbox delivery ${failed.status}: ${failed.lastError ?? "unknown"}`);
  }

  /** The "notify" consumer's handler. Unknown event types are ignored. */
  async handle(e: DomainEvent): Promise<void> {
    if (e.aggregate === "order") {
      const rule = ORDER_RULES[e.type];
      const kitchen = KITCHEN_RULES[e.type];
      if (!rule && !kitchen) return;
      const o = await this.deps.getOrder(e.aggregateId);
      if (!o) return;
      const reason =
        o.closeReason === "NO_COURIER"
          ? "No courier was available -- your order was cancelled and the hold on your card released."
          : `Your order from ${o.restaurantName} was cancelled. Nothing was charged.`;
      const data = { restaurant: o.restaurantName, total: money(o.total), courier: o.courierName ?? "Your courier", reason };
      if (rule) await this.send(e, rule, o.eaterId, data, `/orders/${o.id}`);
      if (kitchen) await this.send(e, kitchen, `restaurant:${o.restaurantId}`, data, `/orders/${o.id}`);
      return;
    }
    if (e.aggregate === "trip") {
      const rule = TRIP_RULES[e.type];
      if (!rule) return;
      const t = await this.deps.getTrip(e.aggregateId);
      if (!t) return;
      const fare = t.state === "COMPLETED" ? (t.fareFinal ?? t.quotedFare) : t.cancelFee;
      const reason = t.cancelFee > 0 ? `Your ride was cancelled. A cancellation fee of ${money(t.cancelFee)} applies.` : "Your ride was cancelled. Nothing was charged.";
      const data = { driver: t.driverName ?? "Your driver", pickup: t.pickup.label, dropoff: t.dropoff.label, fare: money(fare), reason };
      await this.send(e, rule, t.riderId, data, `/trips/${t.id}`);
    }
  }

  // ---- reading ----

  async page(recipient: string, cursor: string | null): Promise<InboxPageView> {
    let before: number | null = null;
    if (cursor !== null) {
      try {
        before = decodeCursor(cursor);
      } catch {
        throw badRequest("BAD_CURSOR", "Not a cursor this API returned");
      }
    }
    const p = await this.deps.store.page(recipient, before, INBOX_PAGE + 1);
    const items = p.items.slice(0, INBOX_PAGE);
    const more = p.items.length > INBOX_PAGE;
    return { items: items.map(({ seq: _s, ...v }) => v), nextCursor: more ? encodeCursor(items.at(-1)!.seq) : null, unread: p.unread };
  }
}

export function inboxRoutes(svc: NotificationService, store: InboxStore, clock: Clock): Router {
  const r = Router();
  const signedIn = (req: Parameters<typeof accountOf>[0]) => inboxRecipient(accountOf(req));
  r.get(
    "/inbox",
    ah(async (req, res) => {
      const recipient = signedIn(req);
      const cursor = typeof req.query.cursor === "string" && req.query.cursor.length <= 64 ? req.query.cursor : null;
      res.json(await svc.page(recipient, cursor));
    }),
  );
  r.post(
    "/inbox/read-all",
    ah(async (req, res) => {
      const recipient = signedIn(req);
      const upTo = int(objectBody(req.body), "upTo", 0, 8.64e15);
      res.json({ updated: await store.markAllRead(recipient, upTo, clock.now()) });
    }),
  );
  r.post(
    "/inbox/:id/read",
    ah(async (req, res) => {
      const recipient = signedIn(req);
      const id = String(req.params.id);
      if (!/^[0-9a-f-]{36}$/.test(id) || !(await store.markRead(recipient, id, clock.now()))) throw notFound("Notification");
      res.json({ ok: true });
    }),
  );
  return r;
}
