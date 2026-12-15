// Typed client for /api/v1/ops. Same error contract as @mirvo/sdk (ApiError with a stable code, Retry-After parsed),
// plus the X-Ops-Token header. A 401 drops the stored token, which sends the console back to sign-in.
import { ApiError, parseRetryAfter, createApiClient } from "@mirvo/sdk";
import {
  OPS_TOKEN_HEADER,
  type ChaosPatch,
  type ChaosView,
  type DrillKind,
  type DrillRun,
  type DrillsView,
  type OpsAlert,
  type OpsHealth,
  type OpsOrderRow,
  type OpsOverview,
  type OpsTripRow,
  type OrderState,
  type SagaRecord,
  type SagaState,
  type SimKnobs,
  type SimStatus,
  type TripState,
} from "@mirvo/core";
import { getToken, setToken } from "./token";

/** A dead-lettered stream entry (server: platform/dlq.ts DlqRecord), as the console shows it. */
export interface DlqItem {
  id: string;
  stream: string;
  group: string;
  type: string;
  aggregateId: string;
  error: string;
  deliveries: number;
  movedAt: number;
  replayedAt: number | null;
  discardedAt: number | null;
}

export interface Whoami {
  ok: true;
  features: { overview: boolean; chaos: boolean; simulator: boolean; drills: boolean };
}

export interface SimView {
  knobs: SimKnobs;
  status: SimStatus | null;
}

export type RefundResult = "requested" | "already";

async function call<T>(method: string, path: string, body?: unknown, token: string | null = getToken()): Promise<T> {
  let res: Response;
  try {
    res = await globalThis.fetch(`/api/v1/ops${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { [OPS_TOKEN_HEADER]: token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "We could not reach the Mirvo api. Check that it is running and try again.");
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const e = (json as { error?: { code?: string; message?: string; details?: unknown; requestId?: string } } | null)?.error;
    if (res.status === 401 && token !== null && token === getToken()) setToken(null);
    const retryAfter = parseRetryAfter(res.headers?.get?.("Retry-After"));
    throw new ApiError(res.status, e?.code ?? (res.status === 429 ? "RATE_LIMITED" : `HTTP_${res.status}`), e?.message ?? "Something went wrong. Please try again.", e?.details, e?.requestId, retryAfter);
  }
  return json as T;
}

const q = (params: Record<string, string | null | undefined>) => {
  const s = Object.entries(params)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v!)}`)
    .join("&");
  return s ? `?${s}` : "";
};

const enc = encodeURIComponent;

export const ops = {
  /** Checks a token before it is stored (sign-in). */
  whoami: (token?: string) => call<Whoami>("GET", "/whoami", undefined, token ?? getToken()),
  overview: (city: string) => call<OpsOverview>("GET", `/overview${q({ city })}`),
  orders: async (state: OrderState | null, city: string | null) => (await call<{ items: OpsOrderRow[] }>("GET", `/orders${q({ state, city })}`)).items,
  trips: async (state: TripState | null, city: string | null) => (await call<{ items: OpsTripRow[] }>("GET", `/trips${q({ state, city })}`)).items,
  alerts: (all: boolean) => call<{ items: OpsAlert[]; open: number }>("GET", `/alerts${all ? "?all=1" : ""}`),
  resolveAlert: (id: string) => call<OpsAlert>("POST", `/alerts/${enc(id)}/resolve`),
  refundOrder: async (id: string) => (await call<{ result: RefundResult }>("POST", `/orders/${enc(id)}/refund`)).result,
  refundTrip: async (id: string) => (await call<{ result: RefundResult }>("POST", `/trips/${enc(id)}/refund`)).result,
  sagas: async (state: SagaState | null) => (await call<{ items: SagaRecord[] }>("GET", `/sagas${q({ state })}`)).items,
  dlq: (all: boolean) => call<{ items: DlqItem[]; open: number }>("GET", `/dlq${all ? "?all=1" : ""}`),
  replay: async (id: string) => (await call<{ result: string }>("POST", `/dlq/${enc(id)}/replay`)).result,
  discard: async (id: string) => (await call<{ result: string }>("POST", `/dlq/${enc(id)}/discard`)).result,
  streams: async () => (await call<{ groups: { group: string; pending: number; lag: number }[] }>("GET", "/streams")).groups,
  outbox: () => call<{ unpublished: number; oldestUnpublishedAt: number | null; total: number }>("GET", "/outbox"),
  republish: async (from: number, to: number) => (await call<{ republished: number }>("POST", "/outbox/republish", { from, to })).republished,
  health: () => call<OpsHealth>("GET", "/health"),
  chaos: () => call<ChaosView>("GET", "/chaos"),
  setChaos: (patch: ChaosPatch) => call<ChaosView>("PUT", "/chaos", patch),
  simulator: () => call<SimView>("GET", "/simulator"),
  setSimulator: (patch: Partial<SimKnobs>) => call<SimView>("PUT", "/simulator", patch),
  drills: () => call<DrillsView>("GET", "/drills"),
  runDrill: (kind: DrillKind) => call<DrillRun>("POST", `/drills/${enc(kind)}/run`),
};

/** The public api (city map geometry): no token needed. */
export const publicApi = createApiClient();
