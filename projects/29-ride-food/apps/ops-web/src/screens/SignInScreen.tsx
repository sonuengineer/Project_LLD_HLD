// Sign-in: the operator pastes OPS_TOKEN. It is checked against GET /ops/whoami before it is kept (sessionStorage).
import { useState, type FormEvent } from "react";
import { KeyRound, ShieldCheck } from "lucide-react";
import { Button, Card, Input, LogoMark } from "@mirvo/ui";
import { ApiError } from "@mirvo/sdk";
import { ops } from "../lib/ops";
import { errorMessage } from "../lib/errors";
import { setToken } from "../lib/token";

export function SignInScreen() {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const token = value.trim();
    if (token.length === 0) {
      setError("Enter the ops token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await ops.whoami(token);
      setToken(token);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? "That token was not accepted." : err instanceof ApiError && err.status === 404 ? "The ops console is not enabled on this server (OPS_TOKEN is not set)." : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="main" className="flex min-h-dvh items-center justify-center bg-surface-sunken px-4 py-10">
      <Card className="w-full max-w-sm p-6">
        <div className="flex items-center gap-3">
          <LogoMark className="h-10 w-10" />
          <div>
            <h1 className="text-title text-ink">Mirvo Ops</h1>
            <p className="text-caption text-ink-muted">Operator console</p>
          </div>
        </div>
        <p className="mt-4 text-body text-ink-muted">Sign in with the ops token configured on the server (OPS_TOKEN). It is kept for this tab only.</p>
        <form className="mt-5 flex flex-col gap-4" onSubmit={submit} noValidate>
          <Input
            label="Ops token"
            type="password"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            error={error ?? undefined}
            leading={<KeyRound className="h-4 w-4" aria-hidden="true" />}
          />
          <Button type="submit" fullWidth loading={busy} leading={<ShieldCheck className="h-4 w-4" aria-hidden="true" />}>
            Sign in
          </Button>
        </form>
      </Card>
    </main>
  );
}
