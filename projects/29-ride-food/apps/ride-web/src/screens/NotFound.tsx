import { Link } from "react-router-dom";
import { EmptyState, Logo, buttonClasses } from "@mirvo/ui";

export function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-surface-sunken px-4">
      <Logo product="Ride" />
      <EmptyState
        title="This page does not exist"
        body="The link may be old or mistyped."
        action={
          <Link to="/" className={buttonClasses("primary")}>
            Go to Mirvo Ride
          </Link>
        }
      />
    </div>
  );
}
