# fetchwarden

A `fetch` for URLs someone else chose. It refuses private, reserved and cloud metadata addresses, so a webhook address, an image link or an identity provider's document cannot point your server at your own network.

**Status: alpha.** Anything may change between versions.

The project is provided as is. There is no promised support, response time or roadmap.

## Use it

```sh
npm install fetchwarden@next
```

```ts
import { createGuardedFetch, EgressError } from "fetchwarden";

const guardedFetch = createGuardedFetch({ timeoutMs: 5_000 });

try {
  const answer = await guardedFetch("https://example.com/hook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  });
  console.log(answer.status);
} catch (error) {
  if (error instanceof EgressError) console.log(error.code, error.sent);
}
```

It runs on Node 22.18 or later and on Bun, and has no dependencies.

## What it does

| Risk                                                                                             | What happens                                                                       |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| An address inside your network: private, loopback, link-local, carrier-grade NAT, cloud metadata | Refused, in IPv4, in IPv6, and in IPv6 forms that carry an IPv4 address            |
| A name that resolves to a public address when checked and to a private one when dialled          | The name is resolved once, and the connection goes to the address that was checked |
| A name with both public and private addresses                                                    | Refused                                                                            |
| A redirect to a private address                                                                  | No redirect is followed                                                            |
| A slow or endless answer                                                                         | A time limit for the whole request and a size limit for the answer                 |
| A compressed answer that unpacks to gigabytes                                                    | Compressed answers are refused                                                     |
| A proxy set in the environment, which would resolve the name itself                              | Ignored                                                                            |

The list of refused ranges follows the [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/) and [IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry/) special-purpose registries, and is exported as `DENIED_PREFIXES`.

## API

`createGuardedFetch(options)` returns a function that takes what `fetch` takes.

| Option             | Default             | What it is                                           |
| ------------------ | ------------------- | ---------------------------------------------------- |
| `timeoutMs`        | 10 seconds          | For the whole request, the answer's body included    |
| `maxResponseBytes` | 1 MiB               | The largest answer taken                             |
| `allowOrigins`     | none                | Origins you trust, dialled even at a private address |
| `ca`               | the runtime's list  | A certificate authority to trust instead, in PEM     |
| `lookup`           | the system resolver | Resolves a host name to all of its addresses         |

`isPublicAddress(address)` answers for one IP address.

A refusal throws an `EgressError`. Its `sent` says whether any of the request may have left, which tells you if a retry could repeat it.

| `code`               | Why                                                           |
| -------------------- | ------------------------------------------------------------- |
| `invalid_url`        | Not an absolute `http` or `https` URL, or it holds a password |
| `address_refused`    | The host is, or resolves to, an address that is not public    |
| `no_address`         | The name did not resolve                                      |
| `connection_failed`  | No connection, or it broke                                    |
| `redirect_refused`   | The answer was a redirect                                     |
| `encoding_refused`   | The answer was compressed                                     |
| `response_too_large` | The answer passed the size limit                              |
| `timeout`            | The time limit passed                                         |

## Limits

- **Answers are held in memory** up to the size limit, not streamed.
- **Each request opens a connection of its own.** Do not use it for many calls to one host you already trust.
- **It guards only the requests made through it.** Add network rules as a second layer where you can.

## When to use something else

- To send all outgoing traffic through one checkpoint, whatever language makes it, use a proxy such as [Smokescreen](https://github.com/stripe/smokescreen).
- For URLs you wrote yourself, use the plain `fetch`.

## Development

You need Node and [Bun](https://bun.sh).

```sh
bun install
bun run typecheck
bun run lint
bun run test     # builds, then runs the tests on Node and on Bun
```

## License

[Apache-2.0](LICENSE).
