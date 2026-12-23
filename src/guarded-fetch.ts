import type { OutgoingHttpHeaders } from "node:http";
import {
  addressesOf,
  type HostLookup,
  lookupAll,
  untilAborted,
} from "./addresses.js";
import { dial, type IncomingAnswer, type OutgoingRequest } from "./dial.js";
import { EgressError } from "./egress-error.js";

export interface GuardedFetchOptions {
  /** For the whole request, the answer's body included. Default 10 seconds. */
  readonly timeoutMs?: number;
  /** Default 1 MiB. */
  readonly maxResponseBytes?: number;
  /** Origins you trust, dialled even at a private address, such as `http://identity.internal:8080`. */
  readonly allowOrigins?: readonly string[];
  /** A certificate authority to trust in place of the runtime's own list, in PEM. */
  readonly ca?: string | Uint8Array;
  /** Resolves a host name to all of its addresses. Default: the system resolver. */
  readonly lookup?: HostLookup;
}

export type GuardedFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);
const BODYLESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
/** Set by the connection itself, never by the caller. */
const CONNECTION_HEADERS = [
  "connection",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

const unsent = { sent: false };

/** Checked before a `Request` is built, since runtimes disagree on which URLs one accepts. */
function checkedUrl(input: string | URL | Request): URL {
  const text = input instanceof Request ? input.url : String(input);
  if (!URL.canParse(text)) {
    throw new EgressError("invalid_url", "not an absolute URL", unsent);
  }
  const url = new URL(text);
  if (!PROTOCOLS.has(url.protocol)) {
    throw new EgressError(
      "invalid_url",
      "only http and https are allowed",
      unsent,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new EgressError(
      "invalid_url",
      "a user name or password in the URL is not allowed",
      unsent,
    );
  }
  return url;
}

function headersOf(
  request: Request,
  url: URL,
  body: Uint8Array | undefined,
): OutgoingHttpHeaders {
  const headers = new Headers(request.headers);
  for (const name of CONNECTION_HEADERS) headers.delete(name);
  headers.set("host", url.host);
  headers.set("accept-encoding", "identity");
  if (body !== undefined) {
    headers.set("content-length", String(body.byteLength));
  }
  return Object.fromEntries(headers);
}

function responseOf(answer: IncomingAnswer, method: string): Response {
  const headers = new Headers();
  for (let index = 0; index < answer.rawHeaders.length; index += 2) {
    headers.append(
      answer.rawHeaders[index] ?? "",
      answer.rawHeaders[index + 1] ?? "",
    );
  }
  const isBodyless = method === "HEAD" || BODYLESS_STATUSES.has(answer.status);
  return new Response(isBodyless ? null : new Uint8Array(answer.body), {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}

/** Tries each address in turn, for as long as nothing of the request has left. */
async function dialFirst(
  outgoing: OutgoingRequest,
  addresses: readonly string[],
  deadline: number,
): Promise<IncomingAnswer> {
  let failure: unknown;
  for (const [index, address] of addresses.entries()) {
    const share = (deadline - performance.now()) / (addresses.length - index);
    try {
      return await dial(outgoing, address, Math.max(share, 1));
    } catch (error) {
      const canTryNext = error instanceof EgressError && !error.sent;
      if (!canTryNext || outgoing.signal.aborted) throw error;
      failure = error;
    }
  }
  throw failure;
}

async function send(
  url: URL,
  request: Request,
  options: GuardedFetchOptions,
  timing: { readonly signal: AbortSignal; readonly deadline: number },
): Promise<Response> {
  const { signal, deadline } = timing;
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const trusted = (options.allowOrigins ?? []).map(
    (one) => new URL(one).origin,
  );
  const body =
    request.body === null
      ? undefined
      : new Uint8Array(await untilAborted(request.arrayBuffer(), signal));
  const addresses = await addressesOf(
    { url, host, isTrusted: trusted.includes(url.origin) },
    options.lookup ?? lookupAll,
    signal,
  );
  const outgoing = {
    url,
    host,
    method: request.method,
    headers: headersOf(request, url, body),
    body,
    signal,
    ca: options.ca,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  };
  const answer = await dialFirst(outgoing, addresses, deadline);
  return responseOf(answer, request.method);
}

/**
 * A `fetch` for URLs someone else chose. It dials only public addresses, dials
 * the very address it checked, follows no redirect, and stops at a time and a
 * size limit. It takes no proxy from the environment.
 */
export function createGuardedFetch(
  options: GuardedFetchOptions = {},
): GuardedFetch {
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  return async function guardedFetch(input, init) {
    const url = checkedUrl(input);
    const request = new Request(input, init);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    const deadline = performance.now() + timeoutMs;
    try {
      return await send(url, request, options, { signal, deadline });
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason;
      if (!timeout.aborted) throw error;
      throw new EgressError(
        "timeout",
        `${url.host} took longer than ${timeoutMs} ms`,
        { sent: error instanceof EgressError && error.sent, cause: error },
      );
    }
  };
}
