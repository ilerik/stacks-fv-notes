// Local-only helper: builds a Pyth Lazer "EVM format" update signed by a TEST key.
// The test key is installed as a trusted signer ONLY inside the simnet fork (harness step,
// impersonating the oracle governance principal). Nothing here touches mainnet.
import * as secp from "@noble/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
(secp as any).utils.hmacSha256Sync = (k: Uint8Array, ...m: Uint8Array[]) => hmac(sha256, k, secp.utils.concatBytes(...m));

export const TEST_PRIV = Uint8Array.from(Buffer.from("11".repeat(32), "hex"));
export const TEST_PUB = secp.getPublicKey(TEST_PRIV, true);

const u = (n: bigint | number, bytes: number) => { const b = Buffer.alloc(bytes); let v = BigInt(n); for (let i = bytes - 1; i >= 0; i--) { b[i] = Number(v & 0xffn); v >>= 8n; } return b; };
const i = (n: bigint | number, bytes: number) => { let v = BigInt(n); if (v < 0n) v = (1n << BigInt(bytes * 8)) + v; return u(v, bytes); };

export type Feed = { id: number; price: bigint; expo: number; conf: bigint; publishers?: number; tsMicros: bigint };
export function buildUpdate(feeds: Feed[], envTsMicros: bigint, channel = 3, priv: Uint8Array = TEST_PRIV): Buffer {
  const parts: Buffer[] = [u(2479346549, 4), u(envTsMicros, 8), u(channel, 1), u(feeds.length, 1)];
  for (const f of feeds) {
    parts.push(u(f.id, 4), u(5, 1));
    parts.push(u(0, 1), i(f.price, 8));
    parts.push(u(4, 1), i(f.expo, 2));
    parts.push(u(5, 1), u(f.conf, 8));
    parts.push(u(3, 1), u(f.publishers ?? 5, 2));
    parts.push(u(12, 1), u(1, 1), u(f.tsMicros, 8));
  }
  const payload = Buffer.concat(parts);
  const hash = keccak_256(payload);
  const [sig, rec] = secp.signSync(hash, priv, { recovered: true, der: false, canonical: true }) as [Uint8Array, number];
  return Buffer.concat([u(706910618, 4), Buffer.from(sig), u(rec, 1), u(payload.length, 2), payload]);
}
