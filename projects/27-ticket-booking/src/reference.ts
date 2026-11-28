// Short booking references ("K7QM2X"): what a customer reads out at the counter. The alphabet drops I, O, 0 and 1
// so a reference cannot be misread. 32 symbols x 6 positions = about 1.07e9 references.

import { randomInt } from "node:crypto";

export const REFERENCE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const REFERENCE_LENGTH = 6;

/** Returns an integer in [0, n). Injectable so tests can force collisions. */
export type RandomInt = (n: number) => number;

export const cryptoRandomInt: RandomInt = (n) => randomInt(n);

export function makeReference(random: RandomInt): string {
  let s = "";
  for (let i = 0; i < REFERENCE_LENGTH; i++) {
    const k = random(REFERENCE_ALPHABET.length);
    if (!Number.isInteger(k) || k < 0 || k >= REFERENCE_ALPHABET.length) throw new RangeError(`random() returned ${k}`);
    s += REFERENCE_ALPHABET[k];
  }
  return s;
}
