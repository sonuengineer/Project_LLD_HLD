// Money is always an integer number of minor units (paise for the synthetic "INR"), never a float.
// JS numbers are exact for integers up to 2^53 - 1, far above any order total here; every helper checks that the
// inputs and the result are safe integers so a float can never sneak in through arithmetic.

export const CURRENCY = "INR" as const;
export type Currency = typeof CURRENCY;

/** An integer amount in minor units. Plain number at runtime; the helpers below keep it an integer. */
export type Minor = number;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

export function assertMinor(value: unknown, what = "amount"): asserts value is Minor {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new MoneyError(`${what} must be an integer number of minor units, got ${String(value)}`);
  }
}

export function addMinor(...values: Minor[]): Minor {
  let sum = 0;
  for (const v of values) {
    assertMinor(v);
    sum += v;
  }
  assertMinor(sum, "sum");
  return sum;
}

export function mulMinor(value: Minor, times: number): Minor {
  assertMinor(value);
  if (!Number.isSafeInteger(times)) throw new MoneyError(`multiplier must be an integer, got ${times}`);
  const out = value * times;
  assertMinor(out, "product");
  return out;
}

/** Parses a BIGINT column (node-postgres returns it as a string) into minor units, refusing anything unsafe. */
export function minorFromDb(value: string | number): Minor {
  const n = typeof value === "number" ? value : Number(value);
  if (typeof value === "string" && !/^-?\d+$/.test(value)) throw new MoneyError(`not an integer: ${value}`);
  assertMinor(n, "database amount");
  return n;
}

/**
 * Formats minor units for display: "Rs 249" when there are no paise, "Rs 249.50" otherwise, with Indian digit
 * grouping ("Rs 1,24,999"). ASCII only on purpose (no currency glyph).
 */
export function formatMinor(value: Minor): string {
  assertMinor(value);
  const negative = value < 0;
  const abs = Math.abs(value);
  const rupees = Math.floor(abs / 100);
  const paise = abs % 100;
  const digits = String(rupees);
  let grouped: string;
  if (digits.length <= 3) {
    grouped = digits;
  } else {
    const last3 = digits.slice(-3);
    let rest = digits.slice(0, -3);
    const parts: string[] = [];
    while (rest.length > 2) {
      parts.unshift(rest.slice(-2));
      rest = rest.slice(0, -2);
    }
    if (rest.length > 0) parts.unshift(rest);
    grouped = `${parts.join(",")},${last3}`;
  }
  const body = paise === 0 ? grouped : `${grouped}.${String(paise).padStart(2, "0")}`;
  return `${negative ? "-" : ""}Rs ${body}`;
}
