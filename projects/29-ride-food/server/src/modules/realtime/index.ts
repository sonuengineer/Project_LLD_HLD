// Public interface of the realtime module (the WebSocket role).
import type { AccountView } from "@mirvo/core";
import type { TopicAuthorizer } from "./server.js";

export { RealtimeServer, DEFAULT_REALTIME, clientAddress, type LocationSink, type RealtimeOptions, type RealtimeStats, type TopicAuthorizer } from "./server.js";

/** The inbox a signed-in account reads: a kitchen shares its restaurant's inbox, everyone else has their own. */
export function inboxRecipient(account: AccountView): string {
  return account.role === "restaurant" && account.restaurantId ? `restaurant:${account.restaurantId}` : account.id;
}

/** Who may follow which topic. Trip and order checks are asked of their owning modules. */
export function topicAuthorizer(deps: {
  canFollowTrip: (account: AccountView, id: string) => Promise<boolean>;
  canFollowOrder: (account: AccountView, id: string) => Promise<boolean>;
}): TopicAuthorizer {
  return async (account, topic) => {
    const i = topic.indexOf(":");
    const kind = topic.slice(0, i);
    const id = topic.slice(i + 1);
    switch (kind) {
      case "trip":
        return deps.canFollowTrip(account, id);
      case "order":
        return deps.canFollowOrder(account, id);
      case "kitchen":
        return account.role === "restaurant" && account.restaurantId === id;
      case "worker":
        return (account.role === "driver" || account.role === "courier") && account.id === id;
      case "menu":
        // public menu changes (price, availability): anyone may follow a restaurant
        return true;
      case "inbox":
        return id === inboxRecipient(account);
      default:
        return false;
    }
  };
}
