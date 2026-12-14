// Tiny hand-written validators for request bodies (no schema library for a handful of endpoints).
import { badRequest } from "./errors.js";

export type Json = Record<string, unknown>;

export function objectBody(body: unknown): Json {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw badRequest("BAD_REQUEST", "Body must be a JSON object");
  return body as Json;
}

export function str(o: Json, key: string, opts: { max?: number; optional?: false } = {}): string {
  const v = o[key];
  if (typeof v !== "string" || v.length === 0 || v.length > (opts.max ?? 100)) throw badRequest("BAD_REQUEST", `"${key}" must be a non-empty string`);
  return v;
}

export function optStr(o: Json, key: string, max = 100): string | undefined {
  return o[key] === undefined ? undefined : str(o, key, { max });
}

export function int(o: Json, key: string, min: number, max: number): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
    throw badRequest("BAD_REQUEST", `"${key}" must be an integer between ${min} and ${max}`);
  }
  return v;
}

export function optInt(o: Json, key: string, min: number, max: number): number | undefined {
  return o[key] === undefined ? undefined : int(o, key, min, max);
}

export function optBool(o: Json, key: string): boolean | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw badRequest("BAD_REQUEST", `"${key}" must be true or false`);
  return v;
}

export function oneOf<T extends string>(o: Json, key: string, allowed: readonly T[]): T {
  const v = o[key];
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
    throw badRequest("BAD_REQUEST", `"${key}" must be one of ${allowed.join(", ")}`);
  }
  return v as T;
}

export function arr(o: Json, key: string, max: number): unknown[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length > max) throw badRequest("BAD_REQUEST", `"${key}" must be a list of at most ${max}`);
  return v;
}
