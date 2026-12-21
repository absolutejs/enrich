import { resolve4, resolve6, resolveMx } from "node:dns/promises";
import {
  recordEnrichFailure,
  recordEnrichProblem,
  recordEnrichSuccess,
} from "./healthLog";

const RANDOM_LOCAL_LENGTH = 16;
const RANDOM_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** DNS could not answer (a timeout, SERVFAIL, a refused query): whether the
 *  domain accepts mail is unknown, which is not the same as "it doesn't". */
export class DnsLookupError extends Error {
  readonly code: string | undefined;
  constructor(domain: string, cause: unknown) {
    const code =
      cause && typeof cause === "object" && "code" in cause
        ? String(cause.code)
        : undefined;
    super(`DNS lookup for ${domain} failed${code ? ` (${code})` : ""}`);
    this.code = code;
    this.name = "DnsLookupError";
  }
}

const codeOf = (error: unknown) =>
  error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;

// The name doesn't exist, or exists without records of that type.
const NO_SUCH_NAME = "ENOTFOUND";
const NO_RECORDS = "ENODATA";

/* Answers are success for health: "no such record" is DNS answering. */
const answered = async <Value>(
  domain: string,
  lookup: () => Promise<Value>,
): Promise<Value | null> => {
  try {
    const value = await lookup();
    recordEnrichSuccess("dns", "resolver");
    return value;
  } catch (error) {
    const code = codeOf(error);
    if (code === NO_SUCH_NAME || code === NO_RECORDS) {
      recordEnrichSuccess("dns", "resolver");
      return null;
    }
    if (code === "ETIMEOUT") recordEnrichProblem("dns", "resolver", "timeout");
    else recordEnrichFailure("dns", "resolver", error);
    throw new DnsLookupError(domain, error);
  }
};

// Mail exchangers for a domain, lowest priority (most preferred) first. Empty
// when the domain doesn't accept mail: it doesn't exist, publishes a null MX
// (RFC 7505), or has neither MX nor an address. A domain with no MX but an
// address takes mail there (the implicit MX of RFC 5321 §5.1). Throws
// DnsLookupError when DNS can't answer, since that says nothing either way.
export const mxHostsFor = async (domain: string) => {
  const records = await answered(domain, () => resolveMx(domain));
  if (records === null) {
    // No MX at all (not a null MX): the domain's own address is its exchanger.
    const v4 = await answered(domain, () => resolve4(domain));
    if (v4 && v4.length > 0) return [domain];
    const v6 = await answered(domain, () => resolve6(domain));
    return v6 && v6.length > 0 ? [domain] : [];
  }

  return records
    .filter((record) => record.exchange)
    .sort((left, right) => left.priority - right.priority)
    .map((record) => record.exchange);
};

// A random local-part used to detect catch-all domains (probe it; if the server
// still accepts, the domain accepts everything).
export const randomLocalpart = () => {
  let out = "";
  for (let index = 0; index < RANDOM_LOCAL_LENGTH; index += 1) {
    out += RANDOM_CHARS.charAt(Math.floor(Math.random() * RANDOM_CHARS.length));
  }

  return out;
};
