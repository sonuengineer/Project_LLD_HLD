// Restaurant and dish search (stage 3): the pure part shared by both adapters.
//
// Retrieval is the store's job (Postgres: a tsvector prefix query over food.search_docs, typo candidates from
// pg_trgm over the word list; memory: the same rules in a loop). Everything that decides WHAT matches and in WHICH
// ORDER is here, so the two adapters return the same results:
//   1. the query is split into words (letters and digits, lower case), at most 6;
//   2. a word that is the start of some indexed word stays as it is; any other word is replaced by up to 3 indexed
//      words with the highest trigram similarity >= 0.3 (pg_trgm's own measure, reimplemented below and checked
//      against Postgres in the integration suite) -- "panir" finds "paneer";
//   3. a document matches when EVERY query word (or one of its replacements) starts some word of its title or body;
//   4. score: per query word, the best of exact title word 3, title prefix 2, exact body word 1.5, body prefix 1;
//      + 1 for an open restaurant, + 0.5 for a restaurant (over a dish) on a tie; then title, then id.
import type { Minor } from "./money.js";

export const SEARCH_LIMITS = { maxWords: 6, maxWordLength: 30, maxQueryLength: 80, similarity: 0.3, corrections: 3, results: 30 } as const;

export type SearchKind = "restaurant" | "dish";

export interface SearchDoc {
  /** "r:<restaurantId>" or "d:<itemId>". */
  id: string;
  cityId: string;
  kind: SearchKind;
  restaurantId: string;
  itemId: string | null;
  title: string;
  /** Cuisines and tagline (restaurant) or description, section and restaurant name (dish). */
  body: string;
  restaurantName: string;
  isOpen: boolean;
  price: Minor | null;
}

export interface SearchHit {
  kind: SearchKind;
  restaurantId: string;
  itemId: string | null;
  title: string;
  restaurantName: string;
  isOpen: boolean;
  price: Minor | null;
  score: number;
  /** The dish's or the kitchen's picture key, added by the API from the catalogue (not stored in the index). */
  imageKey?: string | null;
}

export interface SearchResponse {
  query: string;
  /** The query as searched after typo correction ("paneer" for "panir"); null when nothing was replaced. */
  corrected: string | null;
  items: SearchHit[];
}

/** Lower-case words of letters and digits (the separator rule pg_trgm and the 'simple' text search config share). */
export function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0);
}

/** The query's words, de-duplicated, capped in number and length. */
export function queryWords(q: string): string[] {
  const out: string[] = [];
  for (const w of words(q.slice(0, SEARCH_LIMITS.maxQueryLength))) {
    const t = w.slice(0, SEARCH_LIMITS.maxWordLength);
    if (!out.includes(t)) out.push(t);
    if (out.length === SEARCH_LIMITS.maxWords) break;
  }
  return out;
}

/** pg_trgm's trigrams of a text: each word padded with two spaces in front and one behind, every 3-character slice. */
export function trigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of words(text)) {
    const padded = `  ${w} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  }
  return out;
}

/** pg_trgm's similarity(): shared trigrams / all distinct trigrams of both. 0 when either has none. */
export function trigramSimilarity(a: string, b: string): number {
  const ta = trigrams(a);
  const tb = trigrams(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / (ta.size + tb.size - common);
}

/** The words a query word may stand for: itself when some indexed word starts with it, else its closest indexed words. */
export function alternativesFor(word: string, lexicon: readonly string[]): string[] {
  if (lexicon.some((w) => w.startsWith(word))) return [word];
  return lexicon
    .map((w) => ({ w, s: trigramSimilarity(word, w) }))
    .filter((x) => x.s >= SEARCH_LIMITS.similarity)
    .sort((a, b) => b.s - a.s || (a.w < b.w ? -1 : a.w > b.w ? 1 : 0))
    .slice(0, SEARCH_LIMITS.corrections)
    .map((x) => x.w);
}

export interface PlannedQuery {
  query: string;
  /** One group per query word: the word itself or its replacements (empty = this word matches nothing). */
  groups: string[][];
  corrected: string | null;
}

export function planQuery(q: string, lexicon: readonly string[]): PlannedQuery {
  const qs = queryWords(q);
  const groups = qs.map((w) => alternativesFor(w, lexicon));
  const changed = groups.some((g, i) => g.length > 0 && g[0] !== qs[i]);
  return {
    query: qs.join(" "),
    groups,
    corrected: changed ? groups.map((g, i) => g[0] ?? qs[i]!).join(" ") : null,
  };
}

/** A Postgres tsquery for the groups ('simple' config, prefix match): (a:* | b:*) & c:*. Null if a group is empty. */
export function toTsQuery(groups: readonly string[][]): string | null {
  if (groups.length === 0 || groups.some((g) => g.length === 0)) return null;
  return groups.map((g) => `(${g.map((w) => `${w.replace(/[^a-z0-9]/g, "")}:*`).join(" | ")})`).join(" & ");
}

function wordScore(alt: string, title: string[], body: string[]): number {
  if (title.includes(alt)) return 3;
  if (title.some((w) => w.startsWith(alt))) return 2;
  if (body.includes(alt)) return 1.5;
  if (body.some((w) => w.startsWith(alt))) return 1;
  return 0;
}

/** The document's score for the planned query, or null when some query word matches nothing in it. */
export function scoreDoc(doc: SearchDoc, groups: readonly string[][]): number | null {
  if (groups.length === 0) return null;
  const title = words(doc.title);
  const body = words(doc.body);
  let score = 0;
  for (const g of groups) {
    let best = 0;
    for (const alt of g) best = Math.max(best, wordScore(alt, title, body));
    if (best === 0) return null;
    score += best;
  }
  return score + (doc.isOpen ? 1 : 0) + (doc.kind === "restaurant" ? 0.5 : 0);
}

/** Scores, filters and orders candidate documents (a superset of the matches is fine; non-matches are dropped). */
export function rankDocs(docs: readonly SearchDoc[], plan: PlannedQuery, limit: number = SEARCH_LIMITS.results): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const d of docs) {
    const score = scoreDoc(d, plan.groups);
    if (score === null) continue;
    hits.push({ kind: d.kind, restaurantId: d.restaurantId, itemId: d.itemId, title: d.title, restaurantName: d.restaurantName, isOpen: d.isOpen, price: d.price, score });
  }
  return hits
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title) || (a.itemId ?? "").localeCompare(b.itemId ?? "") || a.restaurantId.localeCompare(b.restaurantId))
    .slice(0, limit);
}

/** The whole search over an in-memory document list (the memory adapter, and the oracle in the parity tests). */
export function searchDocs(docs: readonly SearchDoc[], q: string, limit: number = SEARCH_LIMITS.results): SearchResponse {
  const lexicon = lexiconOf(docs);
  const plan = planQuery(q, lexicon);
  return { query: plan.query, corrected: plan.corrected, items: rankDocs(docs, plan, limit) };
}

/** Every distinct word of the documents' titles and bodies, sorted. */
export function lexiconOf(docs: readonly SearchDoc[]): string[] {
  const set = new Set<string>();
  for (const d of docs) for (const w of words(`${d.title} ${d.body}`)) set.add(w);
  return [...set].sort();
}
