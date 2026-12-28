// Guest identity: one click makes a short-lived account with a role. The role is fixed at creation and enforced by
// the gateway on every route; it is never read from a later request body.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AccountView, Clock, GuestRole, GuestSession, Rand } from "@mirvo/core";
import { guestName } from "./names.js";
import type { IdentityStore } from "./store.js";

export const GUEST_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export class IdentityService {
  constructor(
    private readonly store: IdentityStore,
    private readonly clock: Clock,
    private readonly rand: Rand,
  ) {}

  /** `restaurantId` must already be validated by the caller (the food module owns restaurants). */
  async createGuest(role: GuestRole, restaurantId: string | null): Promise<GuestSession> {
    const now = this.clock.now();
    const expiresAt = now + GUEST_SESSION_TTL_MS;
    const token = randomBytes(32).toString("base64url");
    const account = {
      id: randomUUID(),
      role,
      displayName: guestName(this.rand),
      isGuest: true,
      restaurantId: role === "restaurant" ? restaurantId : null,
      createdAt: now,
      expiresAt,
    };
    await this.store.createAccountWithSession(account, hashToken(token), expiresAt);
    return {
      token,
      account: { id: account.id, role, displayName: account.displayName, restaurantId: account.restaurantId, expiresAt },
    };
  }

  /** Retention: guest accounts expired more than `keepMs` ago are deleted, at most `limit` per call. */
  pruneExpiredGuests = async (keepMs: number, limit: number): Promise<number> => this.store.pruneExpiredGuests(this.clock.now() - keepMs, limit);

  authenticate = async (token: string): Promise<AccountView | null> => this.store.findSession(hashToken(token), this.clock.now());
}
