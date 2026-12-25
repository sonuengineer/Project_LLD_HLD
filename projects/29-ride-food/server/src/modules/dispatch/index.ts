// Public interface of the dispatch module.
export { DispatchService, vehicleFor, type JobOwner, type NewJob } from "./service.js";
export { Dispatcher, type TickStats } from "./dispatcher.js";
export { Fleet } from "./fleet.js";
export { MemoryDispatchStore } from "./store-memory.js";
export { PgDispatchStore } from "./store-pg.js";
export { dispatchRoutes } from "./routes.js";
export { nearbyRoutes } from "./public-routes.js";
export type { DispatchStore, Job, Offer, Worker, AcceptResult } from "./store.js";
