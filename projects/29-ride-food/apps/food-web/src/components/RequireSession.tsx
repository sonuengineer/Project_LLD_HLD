import { useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { Button, EmptyState, Logo } from "@mirvo/ui";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { setSession, useSession } from "../lib/session";

/** Hook for the one-click guest start used by the landing page and the session guard. */
export function useStartEater() {
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async (next = "/eat/address") => {
    setPending(true);
    setError(null);
    try {
      setSession("eater", await api().createGuest({ role: "eater" }));
      navigate(next);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };
  return { start, pending, error };
}

function EaterStart() {
  const { start, pending, error } = useStartEater();
  const location = useLocation();
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-surface-sunken px-4">
      <Logo product="Food" />
      <EmptyState
        title="Start ordering as a guest"
        body="Your guest session has ended or has not started yet. One tap starts a new one; no sign-up, nothing to type."
        action={
          <div className="flex flex-col items-center gap-2">
            <Button size="lg" loading={pending} onClick={() => void start(`${location.pathname}${location.search}`)}>
              Start as a guest
            </Button>
            {error && (
              <p role="alert" className="text-caption text-red-700">
                {error}
              </p>
            )}
          </div>
        }
      />
    </div>
  );
}

export function RequireEater({ children }: { children: ReactNode }) {
  return useSession("eater") ? <>{children}</> : <EaterStart />;
}

export function RequireKitchen({ children }: { children: ReactNode }) {
  return useSession("restaurant") ? <>{children}</> : <Navigate to="/kitchen/start" replace />;
}

export function RequireCourier({ children }: { children: ReactNode }) {
  return useSession("courier") ? <>{children}</> : <Navigate to="/courier/start" replace />;
}
