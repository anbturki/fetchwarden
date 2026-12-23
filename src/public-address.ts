import { BlockList, isIP } from "node:net";
import { DENIED_PREFIXES, GLOBAL_UNICAST_IPV6 } from "./denied-prefixes.js";

const IPV6 = 6;
/** RFC 4291 section 2.5.5.2: `::ffff:a.b.c.d`, or its hex form, is the IPv4 address `a.b.c.d`. */
const IPV4_MAPPED =
  /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i;

function listOf(prefixes: readonly string[]): BlockList {
  const list = new BlockList();
  for (const prefix of prefixes) {
    const [network = "", bits] = prefix.split("/");
    list.addSubnet(
      network,
      Number(bits),
      isIP(network) === IPV6 ? "ipv6" : "ipv4",
    );
  }
  return list;
}

const isIPv6Prefix = (prefix: string) => prefix.includes(":");
const deniedIPv4 = listOf(DENIED_PREFIXES.filter((p) => !isIPv6Prefix(p)));
const deniedIPv6 = listOf(DENIED_PREFIXES.filter(isIPv6Prefix));
const globalIPv6 = listOf([GLOBAL_UNICAST_IPV6]);

/** An IPv4-mapped IPv6 address as its IPv4 address; anything else as given. */
export function unmapped(address: string): string {
  const match = IPV4_MAPPED.exec(address);
  if (match === null) return address;
  const [, dotted, high = "0", low = "0"] = match;
  if (dotted !== undefined) return dotted;
  const words = [high, low].map((word) => Number.parseInt(word, 16));
  return words.flatMap((word) => [word >> 8, word & 0xff]).join(".");
}

/** Whether an IP address is on the public internet. A name, a zoned address or anything else that is not an IP address is not. */
export function isPublicAddress(address: string): boolean {
  if (address.includes("%")) return false;
  const plain = unmapped(address);
  const family = isIP(plain);
  if (family === 0) return false;
  if (family !== IPV6) return !deniedIPv4.check(plain, "ipv4");
  return globalIPv6.check(plain, "ipv6") && !deniedIPv6.check(plain, "ipv6");
}
