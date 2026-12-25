import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterAll, afterEach } from "vitest";

// Measured 2026-12-15: a screen that follows a sign-in appears in about 0.26 s when its file runs alone and in 0.8 to
// 1.7 s in the full parallel run, so the library's 1 s default failed a random test or two. Only the longest wait
// changes: a findBy / waitFor still returns as soon as it matches, and every assertion is the same.
configure({ asyncUtilTimeout: 5_000 });

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

// A Radix toast starts its close timer and does not clear it when it unmounts (@radix-ui/react-toast Toast.startTimer),
// so a toast shown in the last seconds of a file fired after jsdom was gone: "document is not defined". Timers still
// pending when a file has finished are cleared; nothing in a test depends on them any more.
const pending = new Set<ReturnType<typeof setTimeout>>();
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = realSetTimeout(() => {
      pending.delete(id);
      fn(...args);
    }, ms);
    pending.add(id);
    return id;
  },
  realSetTimeout,
) as typeof setTimeout;
afterAll(() => {
  for (const id of pending) clearTimeout(id);
  pending.clear();
});

// jsdom lacks these; Radix and the sticky category nav use them.
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
Object.assign(globalThis, { ResizeObserver: NoopObserver, IntersectionObserver: NoopObserver });
if (!window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) as MediaQueryList;
}
Element.prototype.scrollIntoView = function scrollIntoView() {};
window.scrollTo = () => undefined;
