// TroyaFeeRouter keeper (owner, 30 Nov 2026: "lanjutkan saja" on the fee router switch). The router splits $TROYA's
// creator fees on chain once Pons pays it, and its market-cap tier is the median of hourly price reads that anyone records
// with poke(). Before the switch it needs at least 12 reads (24 make the first day's tier a real median), so this keeper
// records one every hour from now on: every 10 minutes it asks the router (a free eth_call) whether this hour still has no
// read, and only then sends poke() from the gas sponsor, value 0. It signs nothing else, moves no ETH and no coin; the
// switch of the Pons fee recipient itself is a separate step the owner confirms.
//   GET /api/fee-router   the router's reads, tier, next distribution, and whether Pons pays it yet
import { Interface, getAddress } from "ethers";

const ROUTER = "0x76d97f6A3b97d856dBC7FaA6E59a892D87C3Ff3B";
const TROYA = "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074";
const FACTORY = "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e";
const I = new Interface([
  "function poke() returns (bool recorded)",
  "function marketCap() view returns (uint256 mcWei, uint256 n, uint8 tier)",
  "function owner() view returns (address)",
  "function nextDistributionAt() view returns (uint256)",
]);
const POKE = I.getFunction("poke").selector;
let store = null, last = { at: 0, tx: null, error: null };

async function call(fn, args = []) {
  const { rpc } = await import("./robinhood.mjs");
  const h = await rpc("robinhood", "eth_call", [{ to: ROUTER, data: I.encodeFunctionData(fn, args) }, "latest"]);
  return I.decodeFunctionResult(fn, h);
}

async function tick() {
  // would poke() record this hour? (a static call answers without sending anything)
  const [would] = await call("poke").catch(() => [false]);
  if (!would) return;
  const gas = await import("./gas.mjs");
  try {
    const r = await gas.sponsorTx({ to: ROUTER, data: POKE, kind: "router-poke", maxEth: 0.0003 });
    last = { at: Date.now(), tx: r?.hash || r?.tx || null, error: null };
  } catch (e) { last = { at: Date.now(), tx: null, error: e.message }; console.warn("[routerkeeper] poke:", e.message); }
}

export async function routerView() {
  const { rpc, ponsState } = await import("./robinhood.mjs");
  const [mc, owner, next, ps] = await Promise.all([call("marketCap").catch(() => null), call("owner").catch(() => null), call("nextDistributionAt").catch(() => null),
    ponsState(TROYA).catch(() => null)]);
  const recipient = ps?.creatorFeeRecipient ? getAddress(ps.creatorFeeRecipient) : null;
  const n = mc ? Number(mc[1]) : null;
  return {
    router: ROUTER, owner: owner ? getAddress(owner[0]) : null, factory: FACTORY,
    reads: n, tier: mc ? Number(mc[2]) : null, marketCapEth: mc ? Number(mc[0]) / 1e18 : null,
    readyForTier: n != null && n >= 12, fullDay: n != null && n >= 24,
    nextDistributionAt: next ? Number(next[0]) * 1000 : null,
    ponsPaysTo: recipient, switched: !!recipient && recipient === getAddress(ROUTER),
    lastPoke: last,
    note: "The router records one pool price an hour (poke). Its tier needs 12 reads and the first day's tier is a real median after 24. Until Pons pays the router, the server keeps splitting the fees (/stake).",
  };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/fee-router", () => routerView(), { weight: 1, perMin: 30 });
  if (process.env.ROUTER_POKE === "0") return;
  setTimeout(() => tick().catch((e) => console.warn("[routerkeeper]", e.message)), 90_000).unref?.();
  setInterval(() => tick().catch((e) => console.warn("[routerkeeper]", e.message)), 10 * 60_000).unref?.();
}
