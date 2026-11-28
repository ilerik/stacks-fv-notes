// Fetch the deployed Zest v0-8-market source from the public Hiro API and verify its sha256
// against the value pinned in the note (it equals zest-v2-contracts@f2fce52 mainnet/contracts/market/v0-8-market.clar
// after clarinet-name mapping). Read-only; no key needed. Usage: node scripts/fetch-market.mjs
import { createHash } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
const ID = "SP1A27KFY4XERQCCRCARCYD1CC5N7M6688BSYADJ7/v0-8-market";
const PIN = "0cbcded15244d35bf8a0bf8e567ea7c511ba98d3ba12ce6f4d78bcdd13312cc7";
const r = await fetch(`https://api.hiro.so/v2/contracts/source/${ID}?proof=0`);
if (!r.ok) throw new Error(`Hiro ${r.status}`);
const { source } = await r.json();
const h = createHash("sha256").update(source).digest("hex");
if (h !== PIN) throw new Error(`sha256 mismatch: got ${h}, expected ${PIN} (contract changed since the pinned run?)`);
const out = new URL("../.market-src/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("v0-8-market.clar", out), source);
console.log("ok", h, source.length, "bytes");
