import { Link } from "react-router-dom";
import { EmptyState, buttonClasses } from "@mirvo/ui";
import { OpsShell } from "../components/Shell";

export function NotFound() {
  return (
    <OpsShell title="Not found">
      <EmptyState
        title="This page does not exist"
        body="The console has five sections: overview, activity, queues, drills and health."
        action={
          <Link to="/" className={buttonClasses("primary")}>
            Back to the overview
          </Link>
        }
      />
    </OpsShell>
  );
}
