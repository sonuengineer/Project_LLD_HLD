// Fields the gateway adds to every request.
import type { AccountView } from "@mirvo/core";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      account?: AccountView;
      idempotencyKey?: string;
    }
  }
}

export {};
