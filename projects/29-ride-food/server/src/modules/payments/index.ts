// Public interface of the payments-adapter module.
export type { PaymentsPort, AuthoriseResult } from "./port.js";
export { FakePayments, ProviderViolation, type FakePayment } from "./fake.js";
