import { useEffect } from "react";
import { Route, Routes } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useToken } from "./lib/token";
import { ActivityScreen } from "./screens/ActivityScreen";
import { DrillsScreen } from "./screens/DrillsScreen";
import { HealthScreen } from "./screens/HealthScreen";
import { NotFound } from "./screens/NotFound";
import { OverviewScreen } from "./screens/OverviewScreen";
import { QueuesScreen } from "./screens/QueuesScreen";
import { SignInScreen } from "./screens/SignInScreen";

/** Without a token every page is the sign-in form; once signed in, the page that was asked for renders. */
export function App() {
  const token = useToken();
  const qc = useQueryClient();
  useEffect(() => {
    // signed out (or a 401 dropped the token): nothing cached under the old token may be shown again
    if (token === null) qc.clear();
  }, [token, qc]);
  if (token === null) return <SignInScreen />;
  return (
    <Routes>
      <Route path="/" element={<OverviewScreen />} />
      <Route path="/activity" element={<ActivityScreen />} />
      <Route path="/queues" element={<QueuesScreen />} />
      <Route path="/drills" element={<DrillsScreen />} />
      <Route path="/health" element={<HealthScreen />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
