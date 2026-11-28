// A screen's seat map, parsed once from a row layout. Seat ids are row label + position ("A1", "B12"); a gap
// position has no seat, so "A5" does not exist when position 5 of row A is ".".

import { BookingError } from "./errors.js";
import type { RowLayout, SeatCategory } from "./types.js";

export interface SeatInfo {
  seatId: string;
  row: string;
  number: number;
  category: SeatCategory;
  /** Position in seat-map order (row by row, left to right). Used to sort seat lists. */
  order: number;
}

const ROW_LABEL = /^[A-Z]{1,2}$/;
const CATEGORY = /^[A-Z][A-Z0-9_]{0,31}$/;
const ROW_PATTERN = /^[S.]{1,100}$/;
const MAX_ROWS = 100;

function invalid(message: string): never {
  throw new BookingError("INVALID_REQUEST", message);
}

export class SeatMap {
  private readonly seats = new Map<string, SeatInfo>();
  readonly categories: ReadonlySet<SeatCategory>;

  constructor(rows: readonly RowLayout[]) {
    if (!Array.isArray(rows) || rows.length === 0) invalid("a screen needs at least one row");
    if (rows.length > MAX_ROWS) invalid(`a screen has at most ${MAX_ROWS} rows`);
    const labels = new Set<string>();
    const categories = new Set<SeatCategory>();
    let order = 0;
    for (const r of rows) {
      if (typeof r?.row !== "string" || !ROW_LABEL.test(r.row)) invalid(`row label must be 1-2 capital letters: ${String(r?.row)}`);
      if (labels.has(r.row)) invalid(`duplicate row label ${r.row}`);
      labels.add(r.row);
      if (typeof r.category !== "string" || !CATEGORY.test(r.category)) invalid(`bad category for row ${r.row}`);
      if (typeof r.seats !== "string" || !ROW_PATTERN.test(r.seats)) invalid(`row ${r.row}: seats must be 1-100 of "S" or "."`);
      if (!r.seats.includes("S")) invalid(`row ${r.row} has no seats`);
      categories.add(r.category);
      for (let i = 0; i < r.seats.length; i++) {
        if (r.seats[i] !== "S") continue;
        const seatId = `${r.row}${i + 1}`;
        this.seats.set(seatId, Object.freeze({ seatId, row: r.row, number: i + 1, category: r.category, order: order++ }));
      }
    }
    this.categories = categories;
  }

  get(seatId: string): SeatInfo | undefined {
    return this.seats.get(seatId);
  }

  /** Every real seat, in seat-map order. */
  all(): SeatInfo[] {
    return [...this.seats.values()];
  }

  get size(): number {
    return this.seats.size;
  }
}
