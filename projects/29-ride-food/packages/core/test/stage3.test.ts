import { describe, expect, it } from "vitest";
import {
  SAGA_RETRY,
  SEARCH_LIMITS,
  alternativesFor,
  lexiconOf,
  paymentKeys,
  planQuery,
  progressOf,
  queryWords,
  rankDocs,
  sagaId,
  sagaRetryDelayMs,
  sagaStateFor,
  scoreDoc,
  searchDocs,
  toTsQuery,
  trigramSimilarity,
  trigrams,
  words,
  type SagaRecord,
  type SearchDoc,
} from "../src/index.js";

const doc = (id: string, kind: "restaurant" | "dish", title: string, body: string, isOpen = true): SearchDoc => ({
  id,
  cityId: "c",
  kind,
  restaurantId: kind === "restaurant" ? id : "r1",
  itemId: kind === "dish" ? id : null,
  title,
  body,
  restaurantName: "Clay Pot",
  isOpen,
  price: kind === "dish" ? 100 : null,
});

const DOCS = [
  doc("r1", "restaurant", "Clay Pot Kitchen", "north indian tandoor"),
  doc("d1", "dish", "Paneer tikka", "cottage cheese charred in the tandoor"),
  doc("d2", "dish", "Kadai paneer", "paneer with capsicum"),
  doc("d3", "dish", "Masala dosa", "crisp rice crepe with potato", false),
  doc("r2", "restaurant", "Dosa Corner", "south indian"),
];

describe("search core", () => {
  it("words and query words: lower case, letters and digits, de-duplicated, capped", () => {
    expect(words("Paneer-Tikka, 2x!")).toEqual(["paneer", "tikka", "2x"]);
    expect(queryWords("a b a c d e f g h")).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(queryWords("x".repeat(50))).toEqual(["x".repeat(SEARCH_LIMITS.maxWordLength)]);
  });

  it("trigrams and similarity follow pg_trgm", () => {
    expect([...trigrams("cat")].sort()).toEqual(["  c", " ca", "at ", "cat"]);
    expect(trigramSimilarity("paneer", "paneer")).toBe(1);
    expect(trigramSimilarity("", "paneer")).toBe(0);
    // pg_trgm: similarity('panir','paneer') = 0.3 (3 shared of 10 distinct)
    expect(trigramSimilarity("panir", "paneer")).toBeCloseTo(3 / 10, 10);
  });

  it("a word known as a prefix is kept; an unknown one is replaced by its closest words", () => {
    const lex = lexiconOf(DOCS);
    expect(alternativesFor("pan", lex)).toEqual(["pan"]);
    expect(alternativesFor("panir", lex)).toEqual(["paneer"]);
    expect(alternativesFor("zzzz", lex)).toEqual([]);
    const plan = planQuery("Panir tikka", lex);
    expect(plan).toEqual({ query: "panir tikka", groups: [["paneer"], ["tikka"]], corrected: "paneer tikka" });
    expect(planQuery("paneer", lex).corrected).toBeNull();
  });

  it("tsquery: prefix per alternative, AND across words, null when a word matches nothing", () => {
    expect(toTsQuery([["paneer", "panner"], ["tik"]])).toBe("(paneer:* | panner:*) & (tik:*)");
    expect(toTsQuery([["a"], []])).toBeNull();
    expect(toTsQuery([])).toBeNull();
  });

  it("ranking: title over body, exact over prefix, open over closed, restaurants slightly ahead; every word must match", () => {
    expect(scoreDoc(DOCS[1]!, [["paneer"]])).toBe(3 + 1);
    expect(scoreDoc(DOCS[1]!, [["pan"]])).toBe(2 + 1);
    expect(scoreDoc(DOCS[0]!, [["tandoor"]])).toBe(1.5 + 1 + 0.5);
    expect(scoreDoc(DOCS[1]!, [["paneer"], ["nothing"]])).toBeNull();
    const r = searchDocs(DOCS, "dosa");
    expect(r.items.map((i) => i.title)).toEqual(["Dosa Corner", "Masala dosa"]);
    expect(searchDocs(DOCS, "paneer").items.map((i) => i.title)).toEqual(["Kadai paneer", "Paneer tikka"]);
    expect(rankDocs(DOCS, planQuery("paneer", lexiconOf(DOCS)), 1)).toHaveLength(1);
  });
});

describe("saga core", () => {
  it("ids, keys and states", () => {
    expect(sagaId("food_order", "o1")).toBe("food_order:o1");
    expect(paymentKeys.authorise("trip", "t1")).toBe("mirvo-auth-trip-t1");
    expect(paymentKeys.step("refund", "o1", 3)).toBe("mirvo-refund-o1-r3");
    expect(["authorise", "resolve", "capture", "void", "refund"].map((a) => sagaStateFor(a as never))).toEqual(["RUNNING", "RUNNING", "RUNNING", "COMPENSATING", "COMPENSATING"]);
  });

  it("retry delays stay inside [step/2, step) and never exceed the cap", () => {
    for (let n = 1; n < 30; n++) {
      for (const r of [0, 0.25, 0.999]) {
        const step = Math.min(SAGA_RETRY.maxMs, SAGA_RETRY.baseMs * 2 ** (n - 1));
        const d = sagaRetryDelayMs(n, r);
        expect(d).toBeGreaterThanOrEqual(step / 2);
        expect(d).toBeLessThan(step);
      }
    }
    expect(sagaRetryDelayMs(0, 0)).toBe(SAGA_RETRY.baseMs / 2);
    expect(sagaRetryDelayMs(3, 5)).toBeLessThan(SAGA_RETRY.baseMs * 4);
  });

  it("progress shows what the apps need", () => {
    expect(progressOf(null)).toBeNull();
    const s: SagaRecord = { id: "x", kind: "food_order", ownerId: "o", state: "RUNNING", step: "resolve", attempts: 2, round: 1, nextRunAt: 5, lastError: "e", unknownSince: 1, refundAmount: null, version: 3, createdAt: 0, updatedAt: 0 };
    expect(progressOf(s)).toEqual({ saga: "RUNNING", step: "resolve", attempts: 2, lastError: "e", nextRetryAt: 5, refundRequested: false });
    expect(progressOf({ ...s, refundAmount: 10 })!.refundRequested).toBe(true);
  });
});
