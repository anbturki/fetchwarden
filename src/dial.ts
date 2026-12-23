import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { EgressError } from "./egress-error.js";

export interface OutgoingRequest {
  readonly url: URL;
  readonly host: string;
  readonly method: string;
  readonly headers: OutgoingHttpHeaders;
  readonly body: Uint8Array | undefined;
  readonly signal: AbortSignal;
  readonly ca: string | Uint8Array | undefined;
  readonly maxResponseBytes: number;
}

export interface IncomingAnswer {
  readonly status: number;
  readonly statusText: string;
  readonly rawHeaders: readonly string[];
  readonly body: Uint8Array;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);

function tlsOptionsOf(outgoing: OutgoingRequest) {
  const { host } = outgoing;
  return {
    ca: outgoing.ca === undefined ? undefined : Buffer.from(outgoing.ca),
    servername: isIP(host) === 0 ? host : "",
    checkServerIdentity: (
      _dialled: string,
      certificate: Parameters<typeof checkServerIdentity>[1],
    ) => checkServerIdentity(host, certificate),
  };
}

function refusalOf(
  answer: IncomingMessage,
  outgoing: OutgoingRequest,
): EgressError | undefined {
  const { host } = outgoing.url;
  const sent = { sent: true };
  if (REDIRECT_STATUSES.has(answer.statusCode ?? 0)) {
    return new EgressError(
      "redirect_refused",
      `${host} answered with a redirect`,
      sent,
    );
  }
  const encoding = answer.headers["content-encoding"] ?? "identity";
  if (encoding !== "identity") {
    return new EgressError(
      "encoding_refused",
      `${host} answered with an encoding that was not asked for`,
      sent,
    );
  }
  if (
    Number(answer.headers["content-length"] ?? 0) > outgoing.maxResponseBytes &&
    outgoing.method !== "HEAD"
  ) {
    return tooLarge(outgoing);
  }
  return undefined;
}

function tooLarge(outgoing: OutgoingRequest): EgressError {
  return new EgressError(
    "response_too_large",
    `${outgoing.url.host} answered with more than ${outgoing.maxResponseBytes} bytes`,
    { sent: true },
  );
}

async function readBody(
  answer: IncomingMessage,
  outgoing: OutgoingRequest,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of answer as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > outgoing.maxResponseBytes) throw tooLarge(outgoing);
    chunks.push(chunk);
  }
  if (!answer.complete) throw new Error("the answer was cut off");
  return new Uint8Array(Buffer.concat(chunks));
}

async function answerOf(
  answer: IncomingMessage,
  outgoing: OutgoingRequest,
): Promise<IncomingAnswer> {
  const refusal = refusalOf(answer, outgoing);
  if (refusal !== undefined) throw refusal;
  return {
    status: answer.statusCode ?? 0,
    statusText: answer.statusMessage ?? "",
    rawHeaders: answer.rawHeaders,
    body: await readBody(answer, outgoing),
  };
}

/** Sends one request to `address`, the one that was checked: the name is never looked up again. */
export function dial(
  outgoing: OutgoingRequest,
  address: string,
  connectTimeoutMs: number,
): Promise<IncomingAnswer> {
  const { url } = outgoing;
  const isHttps = url.protocol === "https:";
  const send = isHttps ? httpsRequest : httpRequest;
  const readyEvent = isHttps ? "secureConnect" : "connect";
  return new Promise((resolve, reject) => {
    let sent = false;
    let isAnswered = false;
    const request = send({
      host: address,
      port: url.port === "" ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: outgoing.method,
      headers: outgoing.headers,
      signal: outgoing.signal,
      agent: false,
      ...(isHttps ? tlsOptionsOf(outgoing) : undefined),
    });
    const connecting = setTimeout(
      () => request.destroy(new Error("connecting took too long")),
      connectTimeoutMs,
    );
    const fail = (cause: unknown) => {
      clearTimeout(connecting);
      request.destroy();
      if (cause instanceof EgressError) return reject(cause);
      reject(
        new EgressError("connection_failed", `${url.host} did not answer`, {
          sent,
          cause,
        }),
      );
    };
    request.on("socket", (socket) => {
      socket.once(readyEvent, () => {
        sent = true;
        clearTimeout(connecting);
      });
    });
    request.on("error", fail);
    request.on("upgrade", (_answer, socket) => {
      sent = true;
      socket.destroy();
      fail(new Error("the answer switched protocols"));
    });
    request.on("close", () => {
      if (!isAnswered) fail(new Error("the connection closed"));
    });
    request.on("response", (answer) => {
      sent = true;
      isAnswered = true;
      clearTimeout(connecting);
      answerOf(answer, outgoing).then(resolve, fail);
    });
    request.end(outgoing.body);
  });
}
