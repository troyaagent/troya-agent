// F77 Cattle of the Sun (V11 Penelope, 30 Nov 2026): three rules an agent cannot break, enforced by a contract on Robinhood
// Chain (contracts/src/TroyaRulesVault.sol, factory 0xd7BCB460d2d527BF3179C03C34609f6dF69E6ECA, verified on Blockscout).
// Each owner makes their own vault from the factory with their Agent Wallet as the agent: the principal (the vault's
// Chainlink value after any trade stays at or above it), the loss breaker (more than X% below its high-water mark and it
// freezes until the owner unfreezes) and the price guard (a fill worse than the oracle minus the slippage allowed reverts).
// The owner withdraws at any time; the agent can only trade(), through the routers and between the assets the owner listed.
//   GET /api/cattle                 the factory, the assets with Chainlink feeds a vault can list, the default router
//   GET /api/cattle/:owner          that owner's vaults with their rules and state, read from chain
import { Interface, getAddress, isAddress, formatUnits } from "ethers";
import { HttpError } from "./api.mjs";

export const FACTORY = "0xd7BCB460d2d527BF3179C03C34609f6dF69E6ECA";
export const KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const ETH = "0x0000000000000000000000000000000000000000";
const FEEDS_URL = "https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json";
const fac = new Interface([
  "function count(address) view returns (uint256)", "function vaultsOf(address, uint256) view returns (address)",
  "function create(address agent, address[] routers, address[] assetAddrs, address[] feeds, uint32[] maxAges, uint256 principalUsd, uint16 maxDrawdownBps, uint16 maxSlippageBps) returns (address)",
]);
const vault = new Interface([
  "function owner() view returns (address)", "function agent() view returns (address)", "function principalUsd() view returns (uint256)", "function maxDrawdownBps() view returns (uint16)",
  "function maxSlippageBps() view returns (uint16)", "function highWaterUsd() view returns (uint256)", "function frozen() view returns (bool)", "function navUsd() view returns (uint256)",
  "function assetCount() view returns (uint256)", "function assetList(uint256) view returns (address)", "function assets(address) view returns (address feed, uint32 maxAge, uint8 tokenDecimals, bool listed)",
  "function routers(address) view returns (bool)",
]);
export const vaultI = new Interface([
  "function trade(address router, address tokenIn, address tokenOut, uint256 amountIn, bytes data) returns (uint256)",
  "error NotOwner()", "error NotAgent()", "error IsFrozen()", "error RouterNotAllowed()", "error AssetNotListed()", "error SameAsset()", "error BadPrice(address asset)",
  "error StalePrice(address asset)", "error SwapFailed()", "error SpentTooMuch()", "error PriceGuard(uint256 got, uint256 minOut)", "error PrincipalTouched(uint256 navUsd, uint256 principalUsd)", "error BadRules()",
]);
const PLAIN = { IsFrozen: "the vault is frozen by its loss breaker", PriceGuard: "the fill was worse than Chainlink allows (price guard)", PrincipalTouched: "the trade would take the vault under its principal",
  StalePrice: "a Chainlink price is too old, so the vault does not trade", AssetNotListed: "a coin is not listed in the vault", RouterNotAllowed: "the router is not allowed", NotAgent: "this wallet is not the vault's agent", SwapFailed: "the swap itself failed" };
/** The vault's refusal in plain words, from the revert data of a call or a simulation. */
export function reasonOf(e) {
  const data = e?.data || e?.info?.error?.data || e?.error?.data;
  if (typeof data === "string" && data.length >= 10) { try { const pe = vaultI.parseError(data); if (pe) return PLAIN[pe.name] || pe.name; } catch {} }
  return String(e?.shortMessage || e?.message || "reverted").slice(0, 140);
}
let store = null, memo = null;
async function call(to, iface, fn, args = []) {
  const r = await import("./robinhood.mjs");
  const raw = await r.rpc("robinhood", "eth_call", [{ to, data: iface.encodeFunctionData(fn, args) }, "latest"], { timeoutMs: 12_000 });
  return iface.decodeFunctionResult(fn, raw);
}
/** Assets a vault can list: ETH plus every Robinhood stock token with a Chainlink feed (24/7 where Chainlink runs one). */
export async function listable() {
  if (memo && Date.now() - memo.at < 6 * 3600e3) return memo.v;
  let list = await fetch(FEEDS_URL, { signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!Array.isArray(list) || !list.length) list = (await store.readJson("icarius-feeds.json", []).catch(() => [])) || [];
  const eth = list.find((f) => f.name === "ETH / USD");
  const { stockDesk } = await import("./stocks.mjs");
  const desk = await stockDesk().catch(() => ({ assets: [] }));
  const out = eth ? [{ symbol: "ETH", address: ETH, feed: getAddress(eth.proxyAddress), feedName: eth.name, maxAge: 86400 * 2 }] : [];
  const by = {};
  for (const f of list) {
    const d = f.docs || {};
    if (d.assetClass !== "Equities" || !isAddress(f.proxyAddress || "")) continue;
    const sym = String(d.baseAsset || "").toUpperCase();
    const is247 = f.feedType === "247Price" || /24\/7/.test(f.name || "");
    if (!by[sym] || is247) by[sym] = { feed: getAddress(f.proxyAddress), feedName: f.name, is247 };
  }
  for (const a of desk.assets || []) {
    const f = by[a.symbol];
    if (!f) continue;
    // a market-hours feed rests over the weekend: allow 4 days so a Monday trade is not refused for a Friday close
    out.push({ symbol: a.symbol, address: getAddress(a.address), feed: f.feed, feedName: f.feedName, maxAge: f.is247 ? 86400 * 2 : 86400 * 4 });
  }
  memo = { at: Date.now(), v: out };
  return out;
}
/** Tests only: a fixed list when api.robinhood.com cannot be reached from the test machine. */
export const _testListable = (v) => { memo = { at: Date.now(), v }; };
export async function vaultView(addr) {
  const v = getAddress(addr);
  const [owner, agent, principal, dd, slip, hw, frozen, n] = await Promise.all(["owner", "agent", "principalUsd", "maxDrawdownBps", "maxSlippageBps", "highWaterUsd", "frozen", "assetCount"].map((f) => call(v, vault, f).then((x) => x[0])));
  const nav = await call(v, vault, "navUsd").then((x) => Number(formatUnits(x[0], 18))).catch(() => null);
  const addrs = [];
  for (let i = 0; i < Number(n); i++) addrs.push((await call(v, vault, "assetList", [i]))[0]);
  const lst = await listable();
  const assets = [];
  for (const a of addrs) {
    const s = await call(v, vault, "assets", [a]);
    if (s.listed) assets.push({ address: a, symbol: lst.find((x) => x.address.toLowerCase() === a.toLowerCase())?.symbol || a.slice(0, 8), feed: s.feed, maxAge: Number(s.maxAge) });
  }
  return { vault: v, owner, agent, frozen, navUsd: nav, principalUsd: Number(formatUnits(principal, 18)), highWaterUsd: Number(formatUnits(hw, 18)), maxDrawdownPct: Number(dd) / 100, maxSlippagePct: Number(slip) / 100,
    breakerAtUsd: Number(formatUnits(hw, 18)) * (1 - Number(dd) / 10000), assets, kyberAllowed: (await call(v, vault, "routers", [KYBER_ROUTER]))[0], explorer: `https://robinhoodchain.blockscout.com/address/${v}` };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/cattle", async () => ({ factory: FACTORY, factoryExplorer: `https://robinhoodchain.blockscout.com/address/${FACTORY}?tab=contract`, router: KYBER_ROUTER, assets: await listable(),
    createAbi: fac.getFunction("create").format("full"),
    note: "Your own vault, made from the factory with your Agent Wallet as the agent. Three rules the contract enforces: the principal, the loss breaker, the price guard. You can withdraw at any time. Not audited." }), { weight: 1 });
  // the transaction a page asks the owner's wallet to sign; built here so the page needs no ABI library. Nothing is sent.
  const ownerI = new Interface(["function withdraw(address asset, uint256 amount, address to)", "function freeze()", "function unfreeze()", "function setRules(uint256 principalUsd, uint16 maxDrawdownBps, uint16 maxSlippageBps)"]);
  r.post("/api/cattle/build", async ({ body }) => {
    const a = body || {};
    if (a.action === "create") {
      if (!isAddress(String(a.agent || ""))) throw new HttpError(400, "Paste your Agent Wallet's address as the agent.");
      const lst = await listable();
      const picked = lst.filter((x) => x.symbol === "ETH" || (a.assets || []).includes(x.symbol));
      if (picked.length < 2) throw new HttpError(400, "Pick at least one stock token beside ETH.");
      const dd = Math.round(Number(a.drawdownPct) * 100), slip = Math.round(Number(a.slippagePct) * 100);
      if (!(dd >= 100 && dd <= 9000) || !(slip >= 10 && slip <= 1000)) throw new HttpError(400, "The breaker must be 1% to 90% and the price guard 0.1% to 10%.");
      const principal = BigInt(Math.max(0, Math.round(Number(a.principalUsd) || 0))) * 10n ** 18n;
      return { to: FACTORY, value: "0x0", data: fac.encodeFunctionData("create", [getAddress(a.agent), [KYBER_ROUTER], picked.map((x) => x.address), picked.map((x) => x.feed), picked.map((x) => x.maxAge), principal, dd, slip]),
        summary: `A rules vault for ${picked.map((x) => x.symbol).join(", ")}: principal $${(Number(principal / 10n ** 18n)).toLocaleString("en-US")}, breaker ${dd / 100}%, price guard ${slip / 100}%` };
    }
    if (!isAddress(String(a.vault || ""))) throw new HttpError(400, "Which vault?");
    const v = getAddress(a.vault);
    if (a.action === "freeze" || a.action === "unfreeze") return { to: v, value: "0x0", data: ownerI.encodeFunctionData(a.action) };
    if (a.action === "withdraw") {
      if (!isAddress(String(a.asset ?? "")) || !isAddress(String(a.to || ""))) throw new HttpError(400, "Send the asset and your own address.");
      return { to: v, value: "0x0", data: ownerI.encodeFunctionData("withdraw", [getAddress(a.asset), BigInt(String(a.amount || "0")), getAddress(a.to)]) };
    }
    throw new HttpError(400, "Unknown action.");
  }, { weight: 1, perMin: 30 });
  r.get("/api/cattle/:owner", async ({ params }) => {
    if (!isAddress(String(params.owner || ""))) throw new HttpError(400, "Send a wallet address.");
    const o = getAddress(params.owner.toLowerCase());
    const n = Number((await call(FACTORY, fac, "count", [o]))[0]);
    const vaults = [];
    for (let i = Math.max(0, n - 5); i < n; i++) vaults.push(await vaultView((await call(FACTORY, fac, "vaultsOf", [o, i]))[0]).catch((e) => ({ error: e.message })));
    return { owner: o, count: n, vaults };
  }, { weight: 2, perMin: 30 });
}
