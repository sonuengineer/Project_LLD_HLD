import { Route, Routes } from "react-router-dom";
import { RequireDriver, RequireRider } from "./components/RequireSession";
import { DriverEarningsScreen, DriverHomeScreen, DriverStartScreen, DriverTripsScreen } from "./screens/driver/DriverScreens";
import { ScrollToTop } from "./components/ScrollToTop";
import { Landing } from "./screens/Landing";
import { NotFound } from "./screens/NotFound";
import { RideHomeScreen } from "./screens/rider/RideHomeScreen";
import { RidesScreen } from "./screens/rider/RidesScreen";
import { TripScreen } from "./screens/rider/TripScreen";

const rider = (el: JSX.Element) => <RequireRider>{el}</RequireRider>;
const driver = (el: JSX.Element) => <RequireDriver>{el}</RequireDriver>;

export function App() {
  return (
    <>
      <ScrollToTop />
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/ride" element={rider(<RideHomeScreen />)} />
        <Route path="/ride/trips" element={rider(<RidesScreen />)} />
        <Route path="/ride/trips/:id" element={rider(<TripScreen />)} />
        <Route path="/drive/start" element={<DriverStartScreen />} />
        <Route path="/drive" element={driver(<DriverHomeScreen />)} />
        <Route path="/drive/trips" element={driver(<DriverTripsScreen />)} />
        <Route path="/drive/earnings" element={driver(<DriverEarningsScreen />)} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </>
  );
}
