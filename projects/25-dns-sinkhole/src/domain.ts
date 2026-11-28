/**
 * Stage 3: one strict "is this a hostname we would put on a list" check, shared by the blocklist-source parser
 * (src/sources.ts, which SKIPS a bad line) and the admin API (src/admin.ts, which REJECTS a bad request).
 *
 * It accepts what real ad/tracker lists actually contain: letters, digits, "-" and "_" (underscores appear in
 * real tracker hostnames even though they are not legal in a strict RFC 952 hostname), labels of 1-63 bytes,
 * at most 253 characters in total. It rejects IP-address literals (a list entry is a NAME to sinkhole, not an
 * address) and wildcard/adblock syntax ("*.x.com", "||x.com^"), which this project does not interpret.
 */

export class DomainError extends Error {
  override name = "DomainError";
}

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const IPV4ISH = /^\d+(\.\d+){3}$/;

/**
 * Returns the canonical form (lowercased, one trailing dot removed) of a valid domain, or throws DomainError
 * explaining why it is not one. Canonicalisation is the same as wire.ts's canonicalName and blocklist.ts's
 * labelsOf, so a name accepted here matches the same trie path a query for it walks.
 */
export function normalizeDomain(input: string): string {
  if (typeof input !== "string") throw new DomainError("domain must be a string");
  const d = input.trim().toLowerCase().replace(/\.$/, "");
  if (d === "") throw new DomainError("domain is empty");
  if (d.length > 253) throw new DomainError(`domain is longer than 253 characters`);
  if (IPV4ISH.test(d) || d.includes(":")) throw new DomainError(`${JSON.stringify(input)} is an IP address, not a domain`);
  for (const label of d.split(".")) {
    if (label === "") throw new DomainError(`${JSON.stringify(input)} has an empty label`);
    if (!LABEL.test(label)) throw new DomainError(`${JSON.stringify(input)} has an invalid label ${JSON.stringify(label)}`);
  }
  return d;
}

export function isValidDomain(input: string): boolean {
  try {
    normalizeDomain(input);
    return true;
  } catch {
    return false;
  }
}
