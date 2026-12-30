// Idempotency-Key for state-creating POSTs (stage 1: place order). The decision logic is pure (core); this file is
// the storage port, its two adapters, and the Express middleware that wires them around a handler.
//
// Flow: claim the key (IN_PROGRESS) -> run the handler -> 2xx: store the response (DONE) so a retry replays it;
// 4xx / 5xx: release the key so the client may fix the request and try again with the same key.
// The middleware is a fast path, not the only guard: the order row has UNIQUE (eater_id, idempotency_key), so even
// a crash between "order inserted" and "key marked DONE" cannot produce a second order.
import { createHash, randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { canonicalJson, decideIdempotency, isValidIdempotencyKey, type Clock, type IdempotencyRecord } from "@mirvo/core";
import type { Pool } from "./db.js";
import { ApiError, badRequest, sendError, type Logger } from "./errors.js";

export interface IdempotencyStore {
  get(accountId: string, key: string): Promise<IdempotencyRecord | undefined>;
  /** Inserts an IN_PROGRESS claim. False if a row for (account, key) already exists. */
  claim(accountId: string, key: string, requestHash: string, token: string, now: number): Promise<boolean>;
  /** Takes over an IN_PROGRESS claim held by `oldToken`. False if it changed meanwhile. */
  retake(accountId: string, key: string, oldToken: string, newToken: string, now: number): Promise<boolean>;
  /** Stores the response, only if `token` still holds the claim. */
  complete(accountId: string, key: string, token: string, status: number, body: unknown): Promise<boolean>;
  /** Deletes the claim, only if `token` still holds it. */
  release(accountId: string, key: string, token: string): Promise<void>;
  /** Retention: deletes at most `limit` keys created before `before`, oldest first. Returns how many. */
  prune(before: number, limit: number): Promise<number>;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly rows = new Map<string, IdempotencyRecord>();
  /** When each key was first claimed (the Postgres created_at); a retake keeps it. */
  private readonly created = new Map<string, number>();
  private k(a: string, key: string) {
    return `${a}\0${key}`;
  }
  async get(accountId: string, key: string) {
    const r = this.rows.get(this.k(accountId, key));
    return r ? structuredClone(r) : undefined;
  }
  async claim(accountId: string, key: string, requestHash: string, token: string, now: number) {
    const k = this.k(accountId, key);
    if (this.rows.has(k)) return false;
    this.rows.set(k, { requestHash, state: "IN_PROGRESS", claimedAt: now, claimToken: token, responseStatus: null, responseBody: null });
    this.created.set(k, now);
    return true;
  }
  async retake(accountId: string, key: string, oldToken: string, newToken: string, now: number) {
    const r = this.rows.get(this.k(accountId, key));
    if (!r || r.state !== "IN_PROGRESS" || r.claimToken !== oldToken) return false;
    r.claimToken = newToken;
    r.claimedAt = now;
    return true;
  }
  async complete(accountId: string, key: string, token: string, status: number, body: unknown) {
    const r = this.rows.get(this.k(accountId, key));
    if (!r || r.state !== "IN_PROGRESS" || r.claimToken !== token) return false;
    r.state = "DONE";
    r.responseStatus = status;
    r.responseBody = structuredClone(body);
    return true;
  }
  async release(accountId: string, key: string, token: string) {
    const k = this.k(accountId, key);
    const r = this.rows.get(k);
    if (r && r.state === "IN_PROGRESS" && r.claimToken === token) {
      this.rows.delete(k);
      this.created.delete(k);
    }
  }
  async prune(before: number, limit: number) {
    const old = [...this.created].filter(([, at]) => at < before).sort((a, b) => a[1] - b[1]).slice(0, limit);
    for (const [k] of old) {
      this.rows.delete(k);
      this.created.delete(k);
    }
    return old.length;
  }
}

interface Row {
  request_hash: string;
  state: "IN_PROGRESS" | "DONE";
  claimed_at: Date;
  claim_token: string;
  response_status: number | null;
  response_body: unknown;
}

export class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly pool: Pool) {}
  async get(accountId: string, key: string) {
    const r = await this.pool.query<Row>(
      "SELECT request_hash, state, claimed_at, claim_token, response_status, response_body FROM platform.idempotency_keys WHERE account_id = $1 AND key = $2",
      [accountId, key],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    return {
      requestHash: row.request_hash,
      state: row.state,
      claimedAt: row.claimed_at.getTime(),
      claimToken: row.claim_token,
      responseStatus: row.response_status,
      responseBody: row.response_body,
    };
  }
  async claim(accountId: string, key: string, requestHash: string, token: string, now: number) {
    const r = await this.pool.query(
      `INSERT INTO platform.idempotency_keys (account_id, key, request_hash, state, claim_token, claimed_at, created_at)
       VALUES ($1, $2, $3, 'IN_PROGRESS', $4, $5, $5) ON CONFLICT (account_id, key) DO NOTHING`,
      [accountId, key, requestHash, token, new Date(now)],
    );
    return r.rowCount === 1;
  }
  async retake(accountId: string, key: string, oldToken: string, newToken: string, now: number) {
    const r = await this.pool.query(
      `UPDATE platform.idempotency_keys SET claim_token = $4, claimed_at = $5
       WHERE account_id = $1 AND key = $2 AND state = 'IN_PROGRESS' AND claim_token = $3`,
      [accountId, key, oldToken, newToken, new Date(now)],
    );
    return r.rowCount === 1;
  }
  async complete(accountId: string, key: string, token: string, status: number, body: unknown) {
    const r = await this.pool.query(
      `UPDATE platform.idempotency_keys SET state = 'DONE', response_status = $4, response_body = $5
       WHERE account_id = $1 AND key = $2 AND state = 'IN_PROGRESS' AND claim_token = $3`,
      [accountId, key, token, status, JSON.stringify(body)],
    );
    return r.rowCount === 1;
  }
  async release(accountId: string, key: string, token: string) {
    await this.pool.query(
      "DELETE FROM platform.idempotency_keys WHERE account_id = $1 AND key = $2 AND state = 'IN_PROGRESS' AND claim_token = $3",
      [accountId, key, token],
    );
  }
  async prune(before: number, limit: number) {
    // a bounded batch, oldest first, through idempotency_keys_created (migration 001)
    const r = await this.pool.query(
      `DELETE FROM platform.idempotency_keys WHERE (account_id, key) IN (
         SELECT account_id, key FROM platform.idempotency_keys WHERE created_at < $1 ORDER BY created_at LIMIT $2)`,
      [new Date(before), limit],
    );
    return r.rowCount ?? 0;
  }
}

export function requestHash(method: string, path: string, body: unknown): string {
  return createHash("sha256").update(`${method} ${path}\n${canonicalJson(body ?? null)}`).digest("hex");
}

export const IDEMPOTENCY_STALE_MS = 60_000;

/** Express middleware. Requires an authenticated account (keys are scoped per account). */
export function idempotent(store: IdempotencyStore, clock: Clock, log: Logger, staleAfterMs = IDEMPOTENCY_STALE_MS) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const key = req.get("Idempotency-Key");
      if (!isValidIdempotencyKey(key)) {
        throw badRequest("IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (8-64 letters, digits, - or _)");
      }
      const account = req.account;
      if (!account) throw new ApiError(401, "UNAUTHENTICATED", "Sign in first");
      const hash = requestHash(req.method, req.baseUrl + req.path, req.body);
      const token = randomUUID();

      let claimed = false;
      for (let attempt = 0; attempt < 3 && !claimed; attempt++) {
        const existing = await store.get(account.id, key);
        const decision = decideIdempotency(existing, hash, clock.now(), staleAfterMs);
        if (decision === "MISMATCH") {
          throw new ApiError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request");
        }
        if (decision === "IN_PROGRESS") {
          throw new ApiError(409, "IDEMPOTENCY_IN_PROGRESS", "The same request is still being processed", undefined, { "Retry-After": "1" });
        }
        if (decision === "REPLAY") {
          res.set("Idempotent-Replayed", "true");
          res.status(existing!.responseStatus ?? 200).json(existing!.responseBody);
          return;
        }
        claimed =
          decision === "NEW"
            ? await store.claim(account.id, key, hash, token, clock.now())
            : await store.retake(account.id, key, existing!.claimToken, token, clock.now());
      }
      if (!claimed) throw new ApiError(409, "IDEMPOTENCY_IN_PROGRESS", "The same request is still being processed", undefined, { "Retry-After": "1" });

      req.idempotencyKey = key;
      const send = res.json.bind(res);
      res.json = (body: unknown) => {
        const status = res.statusCode;
        const settle = status >= 200 && status < 300 ? store.complete(account.id, key, token, status, body) : store.release(account.id, key, token);
        settle.then(
          () => send(body),
          (e: unknown) => {
            // The response still goes out; the key stays IN_PROGRESS until it is stale, and the unique
            // (eater, key) constraint on orders keeps a later retry from creating a second order.
            log({ level: "warn", requestId: req.requestId, msg: "idempotency settle failed", error: (e as Error).message });
            send(body);
          },
        );
        return res;
      };
      next();
    } catch (e) {
      if (e instanceof ApiError) sendError(req, res, e);
      else next(e);
    }
  };
}
