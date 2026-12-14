// Accounts and sessions. Only the SHA-256 of a session token is stored, so a database leak does not leak sessions.
import type { AccountView, Role } from "@mirvo/core";
import type { Pool } from "../../platform/db.js";

export interface AccountRow {
  id: string;
  role: Role;
  displayName: string;
  isGuest: boolean;
  restaurantId: string | null;
  createdAt: number;
  expiresAt: number | null;
}

export interface IdentityStore {
  createAccountWithSession(account: AccountRow, tokenHash: string, sessionExpiresAt: number): Promise<void>;
  /** The account of a session that has not expired at `now`, else null. */
  findSession(tokenHash: string, now: number): Promise<AccountView | null>;
}

const view = (a: AccountRow): AccountView => ({
  id: a.id,
  role: a.role,
  displayName: a.displayName,
  restaurantId: a.restaurantId,
  expiresAt: a.expiresAt,
});

export class MemoryIdentityStore implements IdentityStore {
  private readonly accounts = new Map<string, AccountRow>();
  private readonly sessions = new Map<string, { accountId: string; expiresAt: number }>();

  async createAccountWithSession(account: AccountRow, tokenHash: string, sessionExpiresAt: number) {
    this.accounts.set(account.id, { ...account });
    this.sessions.set(tokenHash, { accountId: account.id, expiresAt: sessionExpiresAt });
  }

  async findSession(tokenHash: string, now: number) {
    const s = this.sessions.get(tokenHash);
    if (!s || now >= s.expiresAt) return null;
    const a = this.accounts.get(s.accountId);
    return a ? view(a) : null;
  }
}

export class PgIdentityStore implements IdentityStore {
  constructor(private readonly pool: Pool) {}

  async createAccountWithSession(a: AccountRow, tokenHash: string, sessionExpiresAt: number) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `INSERT INTO identity.accounts (id, role, display_name, is_guest, restaurant_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [a.id, a.role, a.displayName, a.isGuest, a.restaurantId, new Date(a.createdAt), a.expiresAt === null ? null : new Date(a.expiresAt)],
      );
      await c.query("INSERT INTO identity.sessions (token_hash, account_id, created_at, expires_at) VALUES ($1, $2, $3, $4)", [
        tokenHash,
        a.id,
        new Date(a.createdAt),
        new Date(sessionExpiresAt),
      ]);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async findSession(tokenHash: string, now: number) {
    const r = await this.pool.query<{ id: string; role: Role; display_name: string; restaurant_id: string | null; expires_at: Date | null }>(
      `SELECT a.id, a.role, a.display_name, a.restaurant_id, a.expires_at
       FROM identity.sessions s JOIN identity.accounts a ON a.id = s.account_id
       WHERE s.token_hash = $1 AND s.expires_at > $2`,
      [tokenHash, new Date(now)],
    );
    const row = r.rows[0];
    if (!row) return null;
    return { id: row.id, role: row.role, displayName: row.display_name, restaurantId: row.restaurant_id, expiresAt: row.expires_at?.getTime() ?? null };
  }
}
