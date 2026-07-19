import { lookup } from "node:dns/promises";
import type { LookupOptions } from "node:dns";
import { isIP, type LookupFunction } from "node:net";

import { Agent } from "undici";

export type DataGoHostResolver = (
  hostname: string,
  signal?: AbortSignal,
) => Promise<string[]>;

export interface ValidatedDataGoContractTarget {
  /** The URL hostname, normalized for an exact lookup-host comparison. */
  hostname: string;
  /** Every address is checked before this value is constructed. */
  addresses: readonly string[];
}

export const defaultDataGoHostResolver: DataGoHostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(
    (entry) => entry.address,
  );

function normalizedHostname(hostname: string): string {
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(
        signal.reason === undefined
          ? "contract request aborted"
          : String(signal.reason),
      );
}

/**
 * Race a potentially non-cancellable system DNS lookup against the request signal.
 * Both resolver outcomes are always observed, so a late rejection cannot become an
 * unhandled promise rejection after the caller has already aborted.
 */
async function resolveHostWithAbort(
  hostname: string,
  signal: AbortSignal,
  resolveHost: DataGoHostResolver,
): Promise<string[]> {
  if (signal.aborted) throw abortError(signal);
  return await new Promise<string[]>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (outcome: "resolve" | "reject", value: string[] | Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (outcome === "resolve") resolvePromise(value as string[]);
      else rejectPromise(value);
    };
    const onAbort = () => finish("reject", abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });

    // The rejection handler remains attached even when abort wins the race.
    Promise.resolve()
      .then(() => resolveHost(hostname, signal))
      .then(
        (addresses) => finish("resolve", addresses),
        (error: unknown) =>
          finish(
            "reject",
            error instanceof Error ? error : new Error(String(error)),
          ),
      );
  });
}

export function forbiddenDataGoContractAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const octets = address.split(".").map(Number);
    if (
      octets.length !== 4 ||
      octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
    ) {
      return true;
    }
    const [first, second, third] = octets as [number, number, number, number];
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      first >= 224 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 0 && (third === 0 || third === 2)) ||
      (first === 192 && second === 88 && third === 99) ||
      (first === 192 && second === 168) ||
      (first === 198 && (second === 18 || second === 19)) ||
      (first === 198 && second === 51 && third === 100) ||
      (first === 203 && second === 0 && third === 113)
    );
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase().split("%")[0] ?? "";
    const firstHextet = Number.parseInt(normalized.split(":", 1)[0] || "0", 16);
    if (
      !Number.isFinite(firstHextet) ||
      firstHextet < 0x2000 ||
      firstHextet > 0x3fff
    ) {
      return true;
    }
    const firstTwo = normalized.match(/^([0-9a-f]+):([0-9a-f]*)(?::|$)/);
    const secondHextet = Number.parseInt(firstTwo?.[2] || "0", 16);
    return (
      firstHextet === 0x2002 ||
      (firstHextet === 0x2001 && secondHextet === 0) ||
      (firstHextet === 0x2001 && secondHextet === 2) ||
      (firstHextet === 0x2001 &&
        secondHextet >= 0x10 &&
        secondHextet <= 0x2f) ||
      (firstHextet === 0x2001 && secondHextet === 0xdb8)
    );
  }
  return true;
}

function unsafeHostName(hostname: string): boolean {
  const normalized = normalizedHostname(hostname);
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal")
  );
}

export async function assertPublicDataGoContractTarget(
  target: URL,
  signal: AbortSignal,
  resolveHost: DataGoHostResolver = defaultDataGoHostResolver,
): Promise<ValidatedDataGoContractTarget> {
  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.username !== "" ||
    target.password !== "" ||
    (target.port !== "" &&
      !(
        (target.protocol === "https:" && target.port === "443") ||
        (target.protocol === "http:" && target.port === "80")
      )) ||
    unsafeHostName(target.hostname)
  ) {
    throw new Error(`unsafe contract URL: ${target.toString()}`);
  }
  if (signal.aborted) throw abortError(signal);
  const hostname = normalizedHostname(target.hostname);
  const addresses = isIP(hostname)
    ? [hostname]
    : await resolveHostWithAbort(hostname, signal, resolveHost);
  if (signal.aborted) throw abortError(signal);
  if (
    addresses.length === 0 ||
    addresses.some(forbiddenDataGoContractAddress)
  ) {
    throw new Error(
      `contract URL did not resolve exclusively to public addresses: ${target.hostname}`,
    );
  }
  return {
    hostname,
    addresses: [...new Set(addresses)],
  };
}

function requestedFamily(options: LookupOptions): 0 | 4 | 6 {
  if (options.family === 4 || options.family === "IPv4") return 4;
  if (options.family === 6 || options.family === "IPv6") return 6;
  return 0;
}

function lookupError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

/**
 * Build the only DNS lookup function used by a request dispatcher. It never calls
 * the OS resolver: the socket can connect only to the already-vetted answer set.
 */
export function createPinnedDataGoLookup(
  validated: ValidatedDataGoContractTarget,
): LookupFunction {
  const expectedHostname = normalizedHostname(validated.hostname);
  const pinned = validated.addresses.map((address) => ({
    address,
    family: isIP(address),
  }));
  if (
    pinned.length === 0 ||
    pinned.some(
      ({ address, family }) =>
        (family !== 4 && family !== 6) ||
        forbiddenDataGoContractAddress(address),
    )
  ) {
    throw new Error("pinned contract lookup requires public IP addresses");
  }

  return (hostname, options, callback) => {
    const actualHostname = normalizedHostname(hostname);
    if (actualHostname !== expectedHostname) {
      queueMicrotask(() =>
        callback(
          lookupError(
            `pinned lookup refused unexpected hostname ${hostname}`,
            "ENOTFOUND",
          ),
          "",
          0,
        ),
      );
      return;
    }
    const family = requestedFamily(options);
    const matches = pinned.filter(
      (entry) => family === 0 || entry.family === family,
    );
    if (matches.length === 0) {
      queueMicrotask(() =>
        callback(
          lookupError(
            `pinned lookup has no IPv${family} answer for ${hostname}`,
            "EAI_ADDRFAMILY",
          ),
          "",
          0,
        ),
      );
      return;
    }
    queueMicrotask(() => {
      if (options.all) callback(null, matches);
      else callback(null, matches[0]!.address, matches[0]!.family);
    });
  };
}

/**
 * The URL remains unchanged, preserving the HTTP Host header and TLS SNI/certificate
 * hostname. Only socket address resolution is replaced by the pinned lookup.
 */
export function createPinnedDataGoDispatcher(
  validated: ValidatedDataGoContractTarget,
): Agent {
  return new Agent({
    connections: 1,
    connect: { lookup: createPinnedDataGoLookup(validated) },
  });
}
