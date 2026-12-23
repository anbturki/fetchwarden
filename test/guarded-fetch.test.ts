import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import {
  type AddressInfo,
  createServer as createSocketServer,
  type Server as SocketServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  createGuardedFetch,
  EgressError,
  type EgressErrorCode,
  isPublicAddress,
} from "../dist/index.js";

const LIMIT = 1000;
let hits = 0;
let directory = "";
let plain: Server;
let secure: Server;

const answers: Record<string, RequestListener> = {
  "/redirect": (_request, response) => {
    response.writeHead(302, { location: "http://169.254.169.254/" }).end();
  },
  "/large": (_request, response) => {
    response.write("x".repeat(LIMIT));
    response.end("x");
  },
  "/gzip": (_request, response) => {
    response.writeHead(200, { "content-encoding": "gzip" }).end("zz");
  },
  "/slow": (_request, response) => {
    response.write("first");
  },
  "/cookies": (_request, response) => {
    response.setHeader("set-cookie", ["a=1", "b=2"]);
    response.writeHead(204).end();
  },
  "/echo": (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const { host } = request.headers;
      const body = Buffer.concat(chunks).toString();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ host, method: request.method, body }));
    });
  },
};

const listener: RequestListener = (request, response) => {
  hits += 1;
  answers[request.url ?? ""]?.(request, response);
};

const portOf = (server: Server | SocketServer) =>
  (server.address() as AddressInfo).port;
const listen = (server: Server) =>
  new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));

function certificate() {
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "ec", "-pkeyopt"],
      ...["ec_paramgen_curve:prime256v1", "-nodes", "-days", "1"],
      ...["-keyout", key, "-out", cert, "-subj", "/CN=good.test"],
      ...["-addext", "subjectAltName=DNS:good.test"],
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

let ca = "";

before(async () => {
  directory = mkdtempSync(join(tmpdir(), "egress-"));
  const pair = certificate();
  ca = pair.cert;
  plain = createServer(listener);
  secure = createTlsServer(pair, listener);
  await Promise.all([listen(plain), listen(secure)]);
});

after(() => {
  for (const server of [plain, secure]) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(directory, { recursive: true });
});

const refusedWith =
  (code: EgressErrorCode, sent: boolean) => (error: unknown) =>
    error instanceof EgressError && error.code === code && error.sent === sent;

const at = (...addresses: string[]) => ({
  lookup: async () => addresses.map((address) => ({ address })),
});

test("a private, reserved or metadata address is never dialled", async () => {
  const guarded = createGuardedFetch();
  const port = portOf(plain);
  const refused = [
    `http://127.0.0.1:${port}/echo`,
    `http://localhost:${port}/echo`,
    `http://2130706433:${port}/echo`,
    `http://0x7f.1:${port}/echo`,
    `http://[::1]:${port}/echo`,
    `http://[::ffff:127.0.0.1]:${port}/echo`,
    `http://[::127.0.0.1]:${port}/echo`,
    `http://0.0.0.0:${port}/echo`,
    "http://169.254.169.254/latest/meta-data/",
    "http://[fd00:ec2::254]/",
    "http://[64:ff9b::a9fe:a9fe]/",
  ];
  const before = hits;
  for (const url of refused) {
    await assert.rejects(
      guarded(url),
      refusedWith("address_refused", false),
      url,
    );
  }
  for (const url of [
    "file:///etc/passwd",
    "/relative",
    "http://user:secret@example.com/",
  ]) {
    await assert.rejects(guarded(url), refusedWith("invalid_url", false), url);
  }
  assert.equal(hits, before);
  for (const address of ["8.8.8.8", "::ffff:8.8.8.8", "2606:4700::1111"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of ["example.com", "", "fe80::1%en0", "2002:7f00:1::"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("a name with one private address is refused, and is looked up once", async () => {
  let lookups = 0;
  const rebinding = createGuardedFetch({
    lookup: async () => {
      lookups += 1;
      const address = lookups === 1 ? "93.184.215.14" : "127.0.0.1";
      return [{ address }];
    },
    timeoutMs: 300,
  });
  const before = hits;
  await assert.rejects(rebinding(`http://rebind.test:${portOf(plain)}/echo`));
  assert.equal(lookups, 1);
  assert.equal(hits, before);
  const mixed = createGuardedFetch(at("93.184.215.14", "10.0.0.1"));
  await assert.rejects(
    mixed("http://mixed.test/"),
    refusedWith("address_refused", false),
  );
  await assert.rejects(
    createGuardedFetch(at())("http://none.test/"),
    refusedWith("no_address", false),
  );
});

test("a trusted origin gets the request as sent, and limits still hold", async () => {
  const origin = `http://good.test:${portOf(plain)}`;
  const guarded = createGuardedFetch({
    ...at("127.0.0.1"),
    allowOrigins: [origin],
    maxResponseBytes: LIMIT,
    timeoutMs: 500,
  });
  const answer = await guarded(`${origin}/echo`, {
    method: "POST",
    headers: { host: "other.test" },
    body: new URLSearchParams({ a: "1" }),
  });
  assert.deepEqual(await answer.json(), {
    host: new URL(origin).host,
    method: "POST",
    body: "a=1",
  });
  const cookies = await guarded(`${origin}/cookies`);
  assert.equal(cookies.status, 204);
  assert.deepEqual(cookies.headers.getSetCookie(), ["a=1", "b=2"]);
  const refusals: Record<string, EgressErrorCode> = {
    "/redirect": "redirect_refused",
    "/large": "response_too_large",
    "/gzip": "encoding_refused",
    "/slow": "timeout",
  };
  for (const [path, code] of Object.entries(refusals)) {
    await assert.rejects(guarded(origin + path), refusedWith(code, true), path);
  }
  const abort = new AbortController();
  const aborted = guarded(`${origin}/slow`, { signal: abort.signal });
  abort.abort(new Error("caller stopped"));
  await assert.rejects(aborted, /caller stopped/);
});

test("an answer that switches protocols fails, and an aborted call leaves nothing behind", async () => {
  const switching = createSocketServer((socket) => {
    socket.unref();
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n",
      ),
    );
  });
  await new Promise<void>((done) =>
    switching.listen(0, "127.0.0.1", () => done()),
  );
  switching.unref();
  const origin = `http://good.test:${portOf(switching)}`;
  const guarded = createGuardedFetch({
    ...at("127.0.0.1"),
    allowOrigins: [origin],
    timeoutMs: 2_000,
  });
  const late = new Promise<"hung">((done) =>
    setTimeout(() => done("hung"), 4_000).unref(),
  );
  await assert.rejects(
    Promise.race([guarded(origin), late]),
    (error) => error instanceof EgressError && error.sent,
  );
  const failing = createGuardedFetch({
    lookup: async () => {
      throw new Error("no such name");
    },
  });
  await assert.rejects(
    failing("http://gone.test/", {
      signal: AbortSignal.abort(new Error("stopped early")),
    }),
    /stopped early/,
  );
  await new Promise((done) => setTimeout(done, 20));
});

test("the next address is tried when one does not connect", async () => {
  const origin = `http://good.test:${portOf(plain)}`;
  const guarded = createGuardedFetch({
    ...at("::1", "127.0.0.1"),
    allowOrigins: [origin],
  });
  assert.equal((await guarded(`${origin}/echo`)).status, 200);
});

test("the certificate must be for the name that was asked for", async () => {
  const port = portOf(secure);
  const names = ["good.test", "bad.test"].map(
    (name) => `https://${name}:${port}`,
  );
  const [good = "", bad = ""] = names;
  const options = { ...at("127.0.0.1"), allowOrigins: names };
  const guarded = createGuardedFetch({ ...options, ca });
  assert.equal((await guarded(`${good}/echo`)).status, 200);
  await assert.rejects(
    guarded(`${bad}/echo`),
    refusedWith("connection_failed", false),
  );
  await assert.rejects(
    createGuardedFetch(options)(`${good}/echo`),
    refusedWith("connection_failed", false),
  );
});
