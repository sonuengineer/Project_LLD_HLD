import { useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { Button, EmptyState, Logo } from "@mirvo/ui";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { setSession, useSession } from "../lib/session";

/** Hook for the one-tap guest start used by the landing page and the session guard. */
export function useStartRider() {
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async (next = "/ride") => {
    setPending(true);
    setError(null);
    try {
      setSession("rider", await api().createGuest({ role: "rider" }));
      navigate(next);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  };
  return { start, pending, error };
}

function RiderStart() {
  const { start, pending, error } = useStartRider();
  const location = useLocation();
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-surface-sunken px-4">
      <Logo product="Ride" />
      <EmptyState
        title="Ride as a guest"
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

export function RequireRider({ children }: { children: ReactNode }) {
  return useSession("rider") ? <>{children}</> : <RiderStart />;
}

export function RequireDriver({ children }: { children: ReactNode }) {
  return useSession("driver") ? <>{children}</> : <Navigate to="/drive/start" replace />;
}
