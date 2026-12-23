import { lookup as systemLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { EgressError } from "./egress-error.js";
import { isPublicAddress, unmapped } from "./public-address.js";

export type HostLookup = (
  host: string,
) => Promise<readonly { readonly address: string }[]>;

export interface Destination {
  readonly url: URL;
  /** The host as a certificate names it: no port, no brackets. */
  readonly host: string;
  readonly isTrusted: boolean;
}

export const lookupAll: HostLookup = (host) =>
  systemLookup(host, { all: true, verbatim: true });

async function resolve(
  host: string,
  lookup: HostLookup,
  signal: AbortSignal,
): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  const noAddress = (cause?: unknown) =>
    new EgressError("no_address", `${host} has no address`, {
      sent: false,
      cause,
    });
  const found = await untilAborted(lookup(host), signal).catch((cause) => {
    throw signal.aborted ? cause : noAddress(cause);
  });
  if (found.length === 0) throw noAddress();
  return found.map((entry) => entry.address);
}

/** The addresses a request may dial. One that is not public refuses them all, unless the origin is trusted. */
export async function addressesOf(
  destination: Destination,
  lookup: HostLookup,
  signal: AbortSignal,
): Promise<string[]> {
  const addresses = await resolve(destination.host, lookup, signal);
  if (!destination.isTrusted && !addresses.every(isPublicAddress)) {
    throw new EgressError(
      "address_refused",
      `${destination.url.host} is not on the public internet`,
      { sent: false },
    );
  }
  return addresses.map(unmapped);
}

export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      work.catch(() => {});
      return abort();
    }
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
