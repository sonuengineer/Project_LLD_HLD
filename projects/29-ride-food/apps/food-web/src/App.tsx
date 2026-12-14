import { Route, Routes } from "react-router-dom";
import { RequireEater, RequireKitchen } from "./components/RequireSession";
import { AddressScreen } from "./screens/AddressScreen";
import { CartScreen } from "./screens/CartScreen";
import { CheckoutScreen } from "./screens/CheckoutScreen";
import { HomeScreen } from "./screens/HomeScreen";
import { KitchenBoardScreen } from "./screens/KitchenBoardScreen";
import { KitchenMenuScreen } from "./screens/KitchenMenuScreen";
import { KitchenStartScreen } from "./screens/KitchenStartScreen";
import { Landing } from "./screens/Landing";
import { NotFound } from "./screens/NotFound";
import { OrdersScreen } from "./screens/OrdersScreen";
import { OrderStatusScreen } from "./screens/OrderStatusScreen";
import { ReceiptScreen } from "./screens/ReceiptScreen";
import { RestaurantScreen } from "./screens/RestaurantScreen";

const eater = (el: JSX.Element) => <RequireEater>{el}</RequireEater>;
const kitchen = (el: JSX.Element) => <RequireKitchen>{el}</RequireKitchen>;

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/eat" element={eater(<HomeScreen />)} />
      <Route path="/eat/address" element={eater(<AddressScreen />)} />
      <Route path="/eat/r/:id" element={eater(<RestaurantScreen />)} />
      <Route path="/eat/cart" element={eater(<CartScreen />)} />
      <Route path="/eat/checkout" element={eater(<CheckoutScreen />)} />
      <Route path="/eat/orders" element={eater(<OrdersScreen />)} />
      <Route path="/eat/orders/:id" element={eater(<OrderStatusScreen />)} />
      <Route path="/eat/orders/:id/receipt" element={eater(<ReceiptScreen />)} />
      <Route path="/kitchen/start" element={<KitchenStartScreen />} />
      <Route path="/kitchen" element={kitchen(<KitchenBoardScreen />)} />
      <Route path="/kitchen/menu" element={kitchen(<KitchenMenuScreen />)} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
