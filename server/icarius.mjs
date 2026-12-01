// F81 Icarius (V11 Penelope, 1 Dec 2026): patience for stock tokens. Icarius of Sparta was Penelope's father, the one who
// begged her to stay; this phase is for people who keep stock tokens for the long run and want to be told only when it
// matters. Read only: Troya never holds a coin and never signs for anyone.
//   · Premium: the price a stock token trades at in its Robinhood Chain pool against Chainlink's Robinhood feed for the same
//     token (the price Morpho lends against; the 24/7 feed where Chainlink runs one). A token far above or below its feed is a
//     bad place to buy or sell.
//   · The issuer's switches: every stock token is a BeaconProxy over one "Stock" contract whose issuer can pause transfers,
//     pause the oracle, mint, burn from any wallet (adminBurn), change the multiplier and the name, and upgrade the code of
//     every stock token at once through the beacon. Their state is read every 10 minutes, with Robinhood's own trading
//     status for each token, and every change is kept with its time.
//   · Guardian: for a Morpho loan against a stock token, the smallest top-up that brings it back to a chosen health (more
//     collateral, or part of the USDG repaid), rehearsed with eth_simulateV1 from the borrower's own address (approve, then
//     the top-up, then the position read back) and handed over as transactions the borrower signs.
//   · Alerts (opt in, signed in): a held stock token trading 3% or more away from its feed, a switch flipped on a held
//     token, a dividend or split within 3 days, a loan under health 1.2 with its Guardian fix. Sent to the Troya inbox and
//     the linked Telegram chat.
//   GET  /api/icarius                       premiums, switches, recent changes
//   GET  /api/icarius/guardian?wallet=&target=1.3
//   GET  /api/icarius/alerts · POST /api/icarius/alerts { on }   (signed in)
import { Interface, getAddress, isAddress } from "ethers";
import { HttpError } from "./api.mjs";
import { rpc, ADDR } from "./robinhood.mjs";

const FILE = "icarius.json";   // { snap, changes: [], alerts: { addr: { on, at } }, sent: { key: t } }
const FEEDS_URL = "https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json";
const OFFICIAL_RPC = "https://rpc.mainnet.chain.robinhood.com";
const BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";   // EIP-1967 beacon
const PREMIUM_ALERT = 3, LOAN_ALERT = 1.2;
const lc = (s) => String(s ?? "").toLowerCase();
let store = null;
const memo = new Map();
async function cached(key, ms, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v;
  const v = await fn();
  memo.set(key, { at: Date.now(), v });
  return v;
}

const stockI = new Interface([
  "function paused() view returns (bool)", "function tokenPaused() view returns (bool)", "function oraclePaused() view returns (bool)",
  "function uiMultiplier() view returns (uint256)", "function newUIMultiplier() view returns (uint256)", "function effectiveAt() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)",
]);
const feedI = new Interface(["function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"]);
const beaconI = new Interface(["function implementation() view returns (address)"]);
const MP = "(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)";
const morphoI = new Interface([
  `function supplyCollateral(${MP} marketParams, uint256 assets, address onBehalf, bytes data)`,
  `function repay(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`,
  "function position(bytes32, address) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function market(bytes32) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
]);
const oracleI = new Interface(["function price() view returns (uint256)"]);
const mc = new Interface(["function aggregate3(tuple(address target,bool allowFailure,bytes callData)[] calls) payable returns (tuple(bool success,bytes returnData)[] returnData)"]);
async function multicall(calls) {
  const out = [];
  for (let i = 0; i < calls.length; i += 250) {
    const part = calls.slice(i, i + 250);
    const raw = await rpc("robinhood", "eth_call", [{ to: ADDR.multicall3, data: mc.encodeFunctionData("aggregate3", [part.map((c) => ({ target: c.to, allowFailure: true, callData: c.data }))]) }, "latest"], { timeoutMs: 20000 });
    out.push(...mc.decodeFunctionResult("aggregate3", raw)[0]);
  }
  return out;
}
const dec = (iface, fn, r) => { try { return r?.success ? iface.decodeFunctionResult(fn, r.returnData) : null; } catch { return null; } };

/* ---------- Chainlink's Robinhood feeds ---------- */
async function feeds() {
  return cached("feeds", 24 * 3600e3, async () => {
    let list = await fetch(FEEDS_URL, { signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (Array.isArray(list) && list.length) await store?.writeJson?.("icarius-feeds.json", list).catch(() => {});
    else list = (await store?.readJson("icarius-feeds.json", []).catch(() => [])) || [];
    const by = {};
    for (const f of list) {
      const d = f.docs || {};
      if (d.assetClass !== "Equities" && !/^Robinhood /.test(f.name || "")) continue;
      const sym = String(d.baseAsset || "").toUpperCase();
      if (!sym || !isAddress(f.proxyAddress || "")) continue;
      const is247 = f.feedType === "247Price" || /24\/7/.test(f.name || "");
      (by[sym] ||= {})[is247 ? "f247" : "fmkt"] = { address: getAddress(f.proxyAddress), name: f.name, decimals: Number(f.decimals ?? 8), heartbeat: Number(f.heartbeat) || null };
    }
    return by;
  });
}

/* ---------- premiums ---------- */
export async function premiums() {
  return cached("premiums", 60_000, async () => {
    const [{ stockDesk }, fd] = await Promise.all([import("./stocks.mjs"), feeds()]);
    const desk = await stockDesk();
    const rows = [];
    for (const a of desk.assets) {
      const f = fd[a.symbol];
      if (!f) continue;
      rows.push({ a, f });
    }
    const calls = rows.flatMap(({ f }) => [f.f247, f.fmkt].map((x) => ({ to: x?.address || ADDR.multicall3, data: feedI.encodeFunctionData("latestRoundData") })));
    const res = calls.length ? await multicall(calls) : [];
    const now = Date.now() / 1000;
    const out = rows.map(({ a, f }, i) => {
      const read = (x, r) => { const v = x ? dec(feedI, "latestRoundData", r) : null; return v && v.answer > 0n ? { price: Number(v.answer) / 10 ** x.decimals, ageMin: Math.max(0, Math.round((now - Number(v.updatedAt)) / 60)), name: x.name, address: x.address } : null; };
      const f247 = read(f.f247, res[2 * i]), fmkt = read(f.fmkt, res[2 * i + 1]);
      const ref = f247 || fmkt;
      const premiumPct = ref && a.priceUsd ? (a.priceUsd / ref.price - 1) * 100 : null;
      const flags = [];
      if (premiumPct != null && Math.abs(premiumPct) >= 2) flags.push(premiumPct > 0 ? `The pool is ${premiumPct.toFixed(1)}% above Chainlink's price: buying here costs more than the share is worth.` : `The pool is ${Math.abs(premiumPct).toFixed(1)}% below Chainlink's price: selling here gets less than the share is worth.`);
      if ((a.liquidityUsd || 0) < 10_000) flags.push("Thin pool: under $10k of liquidity, so one trade moves the price.");
      if (!f247 && fmkt && fmkt.ageMin > 120) flags.push("Chainlink runs no 24/7 feed for this one: outside US market hours the reference is the last close.");
      return { symbol: a.symbol, name: a.name, address: a.address, poolUsd: a.priceUsd, refUsd: ref?.price ?? null, ref: ref ? { feed: ref.name, address: ref.address, ageMin: ref.ageMin, is247: !!f247 } : null,
        premiumPct: premiumPct != null ? Math.round(premiumPct * 100) / 100 : null, liquidityUsd: a.liquidityUsd, volume24hUsd: a.volume24hUsd, multiplier: a.multiplier, flags };
    }).filter((x) => x.refUsd != null && x.premiumPct != null);   // a token with a feed but no pool price has no premium to show
    out.sort((p, q) => Math.abs(q.premiumPct ?? 0) - Math.abs(p.premiumPct ?? 0));
    return out;
  });
}

/* ---------- the issuer's switches ---------- */
export const POWERS = [
  { key: "pause", text: "Pause every transfer of a token (paused, tokenPaused)." },
  { key: "oracle", text: "Pause the token's oracle (oraclePaused): lending markets that read it stop pricing it." },
  { key: "mint", text: "Mint new tokens (mint)." },
  { key: "adminBurn", text: "Burn tokens from any wallet (adminBurn)." },
  { key: "multiplier", text: "Change the multiplier that dividends and splits move (updateMultiplier), with a time it takes effect." },
  { key: "metadata", text: "Rename a token (setMetadata)." },
  { key: "upgrade", text: "Replace the code of every stock token at once: they are BeaconProxy contracts over one beacon." },
  { key: "trading", text: "Off chain: Robinhood sets each token's trading status (market, extended and overnight hours) and whether it can move between chains." },
];
async function rhAssets() {
  const r = await fetch("https://api.robinhood.com/rhj/assets", { headers: { accept: "application/json", "user-agent": "troya-agent/0.2" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Robinhood API ${r.status}`);
  return (await r.json()).assets || [];
}
const tradeStatus = (x) => {
  const t = x.tradingCapabilities || {};
  const s = (k) => String(t[k]?.whole || "").replace(/^TRADING_STATUS_/, "").toLowerCase() || "unknown";
  return `market ${s("market")}, extended ${s("extended")}, overnight ${s("overnight")}`;
};
async function snapshot() {
  const assets = (await rhAssets()).map((x) => {
    const dep = (x.deployments || []).find((d) => d.chainId === 4663);
    return dep ? { symbol: x.tokenSymbol, address: lc(dep.contractAddress), status: String(x.status || "").replace(/^ASSET_STATUS_/, "").toLowerCase(), trading: tradeStatus(x), transporter: !!dep.transporterEnabled, pendingMultiplier: x.pendingMultiplier || null } : null;
  }).filter(Boolean);
  const fns = ["paused", "tokenPaused", "oraclePaused", "uiMultiplier", "newUIMultiplier", "effectiveAt"];
  const res = await multicall(assets.flatMap((a) => fns.map((fn) => ({ to: a.address, data: stockI.encodeFunctionData(fn) }))));
  const tokens = {};
  assets.forEach((a, i) => {
    const v = (k) => dec(stockI, fns[k], res[i * fns.length + k])?.[0];
    const b = (k) => (v(k) == null ? null : !!v(k));
    const n = (k) => (v(k) == null ? null : v(k).toString());
    tokens[a.address] = { symbol: a.symbol, status: a.status, trading: a.trading, transporter: a.transporter, paused: b(0), tokenPaused: b(1), oraclePaused: b(2), multiplier: n(3), newMultiplier: n(4), effectiveAt: n(5) };
  });
  // the beacon: read from a few of the biggest tokens (they share one), then its implementation
  const beacons = {};
  for (const a of assets.slice(0, 6)) {
    const raw = await rpc("robinhood", "eth_getStorageAt", [a.address, BEACON_SLOT, "latest"], { timeoutMs: 10000 }).catch(() => null);
    if (raw && /^0x[0-9a-f]{64}$/i.test(raw) && BigInt(raw) !== 0n) beacons[getAddress("0x" + raw.slice(26))] = true;
  }
  const impl = {};
  for (const b of Object.keys(beacons)) {
    const r = await rpc("robinhood", "eth_call", [{ to: b, data: beaconI.encodeFunctionData("implementation") }, "latest"], { timeoutMs: 10000 }).catch(() => null);
    if (r && r.length >= 66) impl[b] = getAddress("0x" + r.slice(26, 66));
  }
  return { at: Date.now(), tokens, beacons: impl };
}
const FIELDS = [["status", "Robinhood status"], ["trading", "trading status"], ["transporter", "moving between chains"], ["paused", "paused"], ["tokenPaused", "transfers paused"], ["oraclePaused", "oracle paused"], ["multiplier", "multiplier"], ["newMultiplier", "next multiplier"], ["effectiveAt", "next multiplier's start"]];
export function diff(prev, next) {
  if (!prev) return [];
  const out = [];
  for (const [addr, t] of Object.entries(next.tokens || {})) {
    const p = prev.tokens?.[addr];
    if (!p) { out.push({ t: next.at, symbol: t.symbol, address: addr, what: "listed", from: null, to: "new stock token" }); continue; }
    for (const [k, label] of FIELDS) {
      if (p[k] == null || t[k] == null || String(p[k]) === String(t[k])) continue;
      out.push({ t: next.at, symbol: t.symbol, address: addr, what: label, from: String(p[k]), to: String(t[k]) });
    }
  }
  for (const [b, impl] of Object.entries(next.beacons || {})) {
    const was = prev.beacons?.[b];
    if (was && lc(was) !== lc(impl)) out.push({ t: next.at, symbol: "ALL", address: b, what: "code of every stock token (beacon upgrade)", from: was, to: impl });
  }
  return out;
}
let snapBusy = false;
async function snapTick() {
  if (snapBusy || !store) return;
  snapBusy = true;
  try {
    const next = await snapshot();
    let fresh = [];
    await store.update(FILE, {}, (d) => {
      fresh = diff(d.snap, next);
      d.since ||= next.at;
      d.snap = next;
      d.changes = [...fresh, ...(d.changes || [])].slice(0, 500);
      return d;
    });
    if (fresh.length) alertSwitches(fresh).catch((e) => console.warn("[icarius] switch alerts", e.message));
  } catch (e) { console.warn("[icarius] snapshot", e.message); }
  finally { snapBusy = false; }
}

/* ---------- Guardian ---------- */
// the same node rotation Hephaestus uses: free nodes first, a 429 moves to the next one
const OFFICIAL = async (method, params) => (await import("./hephaestus.mjs")).simRpc(method, params, 20_000);
const ceilDiv = (a, b) => (a + b - 1n) / b;
/** The smallest fixes (pure math): extra collateral, or USDG repaid, that bring a loan to health `target`. */
export function planFor({ collateralRaw, borrowRaw, priceRaw, lltvRaw, target = 1.3, buffer = 1.005 }) {
  const coll = BigInt(collateralRaw), borrow = BigInt(borrowRaw), price = BigInt(priceRaw), lltv = BigInt(lltvRaw);
  if (borrow === 0n || price === 0n || lltv === 0n) return null;
  const T = BigInt(Math.round(target * buffer * 1e6));   // target health, 6 decimals
  // health = coll·price/1e36 · lltv/1e18 / borrow  ≥ T/1e6  →  coll ≥ borrow·T·1e36·1e18 / (price·lltv·1e6)
  const needColl = ceilDiv(borrow * T * 10n ** 36n * 10n ** 18n, price * lltv * 10n ** 6n);
  const addColl = needColl > coll ? needColl - coll : 0n;
  const maxBorrow = coll * price / 10n ** 36n * lltv / 10n ** 18n;
  const keep = maxBorrow * 10n ** 6n / T;   // the most this loan can be at health T
  const repay = borrow > keep ? borrow - keep : 0n;
  return { addCollateralRaw: addColl.toString(), repayRaw: repay.toString(), repayAll: repay >= borrow };
}
async function rehearse(owner, steps, readBack) {
  try {
    const calls = [...steps.map((s) => ({ from: owner, to: s.to, data: s.data })), { from: owner, to: readBack.to, data: readBack.data }];
    const r = await OFFICIAL("eth_simulateV1", [{ blockStateCalls: [{ calls }] }, "latest"]);
    const res = r?.[0]?.calls || [];
    const failed = res.findIndex((c) => c.status !== "0x1");
    if (failed >= 0) return { ok: false, failedAt: failed < steps.length ? steps[failed].label : "read back", error: res[failed]?.error?.message || "reverted" };
    return { ok: true, readBack: res.at(-1)?.returnData || null };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 160) }; }
}
export async function guardian(wallet, target = 1.3) {
  if (!isAddress(String(wallet || ""))) throw new HttpError(400, "Send the borrower's wallet address.");
  const W = getAddress(lc(wallet));
  const t = Math.min(3, Math.max(1.05, Number(target) || 1.3));
  const { stockLoans, MORPHO } = await import("./stocks.mjs");
  const data = await stockLoans(W);
  const markets = new Map(data.markets.map((m) => [m.id, m]));
  const loans = [];
  for (const l of data.loans) {
    const m = markets.get(l.marketId);
    if (!m || !(BigInt(l.borrowRaw || "0") > 0n)) { loans.push({ ...l, plan: null, note: "No USDG borrowed: nothing can be liquidated." }); continue; }
    const pr = await rpc("robinhood", "eth_call", [{ to: m.oracle, data: oracleI.encodeFunctionData("price") }, "latest"], { timeoutMs: 10000 });
    const priceRaw = oracleI.decodeFunctionResult("price", pr)[0];
    const p = planFor({ collateralRaw: l.collateralRaw, borrowRaw: l.borrowRaw, priceRaw, lltvRaw: m.lltv, target: t });
    const mp = [m.loanToken, m.collateralToken, m.oracle, m.irm, m.lltv];
    const [bal] = await multicall([
      { to: m.collateralToken, data: stockI.encodeFunctionData("balanceOf", [W]) }, { to: m.loanToken, data: stockI.encodeFunctionData("balanceOf", [W]) },
    ]).then((r) => [r.map((x) => dec(stockI, "balanceOf", x)?.[0] ?? 0n)]);
    const readBack = { to: MORPHO, data: morphoI.encodeFunctionData("position", [m.id, W]) };
    const opts = [];
    const maxBorrowOf = (coll) => coll * BigInt(priceRaw) / 10n ** 36n * BigInt(m.lltv) / 10n ** 18n;
    // the position as the rehearsal left it: the collateral Morpho now holds for the wallet
    const collAfter = (ret) => { try { return BigInt(morphoI.decodeFunctionResult("position", ret).collateral); } catch { return null; } };
    if (p && BigInt(p.addCollateralRaw) > 0n) {
      const amt = BigInt(p.addCollateralRaw);
      const steps = [
        { label: `Approve ${l.symbol} for Morpho`, to: m.collateralToken, data: stockI.encodeFunctionData("approve", [MORPHO, amt]) },
        { label: `Add ${l.symbol} as collateral`, to: MORPHO, data: morphoI.encodeFunctionData("supplyCollateral", [mp, amt, W, "0x"]) },
      ];
      const sim = bal[0] >= amt ? await rehearse(W, steps, readBack) : { ok: false, error: `The wallet holds ${Number(bal[0]) / 1e18} ${l.symbol} and the fix needs ${Number(amt) / 1e18}.` };
      const ca = sim.ok ? collAfter(sim.readBack) : null;
      const hAfter = ca != null ? Number(maxBorrowOf(ca)) / Number(l.borrowRaw) : null;
      opts.push({ kind: "collateral", label: `Add ${(Number(amt) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${l.symbol}`, amountRaw: amt.toString(), amount: Number(amt) / 1e18,
        usd: l.priceUsd ? (Number(amt) / 1e18) * l.priceUsd : null, healthAfter: hAfter != null ? Math.round(hAfter * 1000) / 1000 : null, rehearsal: sim.ok ? "passed" : `failed: ${sim.error}${sim.failedAt ? ` (${sim.failedAt})` : ""}`, steps });
    }
    if (p && BigInt(p.repayRaw) > 0n) {
      const amt = BigInt(p.repayRaw);
      const all = p.repayAll;
      const approveAmt = all ? amt + amt / 100n + 1_000_000n : amt;   // repaying all: shares, with room for interest accrued until it lands
      const steps = [
        { label: "Approve USDG for Morpho", to: m.loanToken, data: stockI.encodeFunctionData("approve", [MORPHO, approveAmt]) },
        { label: all ? "Repay the whole loan" : `Repay ${(Number(amt) / 1e6).toFixed(2)} USDG`, to: MORPHO, data: all ? morphoI.encodeFunctionData("repay", [mp, 0n, BigInt(l.borrowShares), W, "0x"]) : morphoI.encodeFunctionData("repay", [mp, amt, 0n, W, "0x"]) },
      ];
      const sim = bal[1] >= approveAmt ? await rehearse(W, steps, readBack) : { ok: false, error: `The wallet holds ${(Number(bal[1]) / 1e6).toFixed(2)} USDG and the fix needs ${(Number(approveAmt) / 1e6).toFixed(2)}.` };
      const hAfter = sim.ok && !all ? Number(maxBorrowOf(BigInt(l.collateralRaw))) / (Number(l.borrowRaw) - Number(amt)) : null;
      opts.push({ kind: "repay", label: all ? "Repay the whole loan" : `Repay ${(Number(amt) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} USDG`, amountRaw: amt.toString(), amount: Number(amt) / 1e6, usd: Number(amt) / 1e6,
        healthAfter: all ? null : hAfter != null && isFinite(hAfter) ? Math.round(hAfter * 1000) / 1000 : null, rehearsal: sim.ok ? "passed" : `failed: ${sim.error}${sim.failedAt ? ` (${sim.failedAt})` : ""}`, steps });
    }
    // the wallet cannot cover the full fix: also what it can do with what it holds right now (part of the way to the target),
    // rehearsed the same way, so a borrower short of funds still gets a step that helps instead of two refusals
    const fullColl = p ? BigInt(p.addCollateralRaw) : 0n, fullRepay = p ? BigInt(p.repayRaw) : 0n;
    if (fullColl > 0n && bal[0] * 100n >= fullColl && bal[0] < fullColl) {             // at least 1% of the fix, or it is not worth a signature
      const amt = bal[0];
      const steps = [
        { label: `Approve ${l.symbol} for Morpho`, to: m.collateralToken, data: stockI.encodeFunctionData("approve", [MORPHO, amt]) },
        { label: `Add ${l.symbol} as collateral`, to: MORPHO, data: morphoI.encodeFunctionData("supplyCollateral", [mp, amt, W, "0x"]) },
      ];
      const sim = await rehearse(W, steps, readBack);
      const ca = sim.ok ? collAfter(sim.readBack) : null;
      const hAfter = ca != null ? Number(maxBorrowOf(ca)) / Number(l.borrowRaw) : null;
      opts.push({ kind: "collateral_part", partial: true, label: `Add all the ${l.symbol} you hold: ${(Number(amt) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 6 })} (part of the way)`, amountRaw: amt.toString(), amount: Number(amt) / 1e18,
        usd: l.priceUsd ? (Number(amt) / 1e18) * l.priceUsd : null, healthAfter: hAfter != null ? Math.round(hAfter * 1000) / 1000 : null, rehearsal: sim.ok ? "passed" : `failed: ${sim.error}${sim.failedAt ? ` (${sim.failedAt})` : ""}`, steps });
    }
    const fullRepayNeeds = p?.repayAll ? fullRepay + fullRepay / 100n + 1_000_000n : fullRepay;
    if (fullRepay > 0n && bal[1] >= 10_000n && bal[1] * 100n >= fullRepay && bal[1] < fullRepayNeeds && bal[1] < BigInt(l.borrowRaw)) {
      const amt = bal[1];
      const steps = [
        { label: "Approve USDG for Morpho", to: m.loanToken, data: stockI.encodeFunctionData("approve", [MORPHO, amt]) },
        { label: `Repay ${(Number(amt) / 1e6).toFixed(2)} USDG`, to: MORPHO, data: morphoI.encodeFunctionData("repay", [mp, amt, 0n, W, "0x"]) },
      ];
      const sim = await rehearse(W, steps, readBack);
      const hAfter = sim.ok ? Number(maxBorrowOf(BigInt(l.collateralRaw))) / (Number(l.borrowRaw) - Number(amt)) : null;
      opts.push({ kind: "repay_part", partial: true, label: `Repay all the USDG you hold: ${(Number(amt) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} (part of the way)`, amountRaw: amt.toString(), amount: Number(amt) / 1e6, usd: Number(amt) / 1e6,
        healthAfter: hAfter != null && isFinite(hAfter) ? Math.round(hAfter * 1000) / 1000 : null, rehearsal: sim.ok ? "passed" : `failed: ${sim.error}${sim.failedAt ? ` (${sim.failedAt})` : ""}`, steps });
    }
    loans.push({ ...l, target: t, healthy: l.health != null && l.health >= t, options: opts,
      walletHas: { collateral: Number(bal[0]) / 1e18, usdg: Number(bal[1]) / 1e6 } });
  }
  return { wallet: W, target: t, loans, morpho: MORPHO, chainId: 4663,
    note: "Each fix was rehearsed from your own address on the current block (eth_simulateV1: approve, then the top-up, then your position read back). Prices move: sign soon, or check again. Troya never holds your coins and never signs for you." };
}

/* ---------- alerts (opt in) ---------- */
async function sendOnce(addr, key, title, body, everyMs = 24 * 3600e3) {
  let send = false;
  await store.update(FILE, {}, (d) => {
    d.sent ||= {};
    const k = `${lc(addr)}|${key}`;
    if (!d.sent[k] || Date.now() - d.sent[k] > everyMs) { d.sent[k] = Date.now(); send = true; }
    const cut = Date.now() - 7 * 86400e3;
    for (const [x, t] of Object.entries(d.sent)) if (t < cut) delete d.sent[x];
    return d;
  });
  if (send) await (await import("./inbox.mjs")).addInbox(addr, { kind: "icarius", title, body });
  return send;
}
async function holdings(addr) {
  const d = await store.readJson(FILE, {});
  const toks = Object.entries(d.snap?.tokens || {});
  const res = await multicall(toks.map(([a]) => ({ to: a, data: stockI.encodeFunctionData("balanceOf", [addr]) })));
  const out = {};
  toks.forEach(([a, t], i) => { const v = dec(stockI, "balanceOf", res[i])?.[0]; if (v && v > 0n) out[a] = { symbol: t.symbol, amount: Number(v) / 1e18 }; });
  return out;
}
async function optedIn() {
  const d = await store.readJson(FILE, {});
  return Object.entries(d.alerts || {}).filter(([, v]) => v.on).map(([a]) => a);
}
async function alertSwitches(changes) {
  for (const a of await optedIn()) {
    const held = await holdings(a).catch(() => ({}));
    for (const c of changes) {
      if (c.symbol !== "ALL" && !held[c.address]) continue;
      await sendOnce(a, `sw|${c.address}|${c.what}|${c.to}`, `Icarius: ${c.symbol === "ALL" ? "every stock token" : c.symbol} ${c.what} changed`, `From ${c.from} to ${c.to}. troya.codes/icarius`, 7 * 86400e3);
    }
  }
}
let alertBusy = false;
async function alertTick() {
  if (alertBusy || !store) return;
  alertBusy = true;
  try {
    const people = await optedIn();
    if (!people.length) return;
    const prem = await premiums().catch(() => []);
    const byAddr = new Map(prem.map((p) => [lc(p.address), p]));
    const { stockDesk } = await import("./stocks.mjs");
    const desk = await stockDesk().catch(() => ({ actions: [] }));
    const soon = (desk.actions || []).filter((x) => x.status === "upcoming" && x.date && (Date.parse(x.date) - Date.now()) < 3 * 86400e3 && Date.parse(x.date) > Date.now() - 86400e3);
    for (const a of people) {
      const held = await holdings(a).catch(() => ({}));
      for (const [addr, h] of Object.entries(held)) {
        const p = byAddr.get(addr);
        if (p?.premiumPct != null && Math.abs(p.premiumPct) >= PREMIUM_ALERT && (p.liquidityUsd || 0) >= 1000)
          await sendOnce(a, `prem|${addr}|${p.premiumPct > 0 ? "up" : "down"}`, `Icarius: ${h.symbol} trades ${Math.abs(p.premiumPct).toFixed(1)}% ${p.premiumPct > 0 ? "above" : "below"} its Chainlink price`,
            `Pool $${p.poolUsd?.toFixed(2)} against $${p.refUsd?.toFixed(2)} on ${p.ref?.feed}. ${p.premiumPct > 0 ? "Buying in this pool now costs more than the share is worth." : "Selling in this pool now gets less than the share is worth."} troya.codes/icarius`);
        for (const x of soon.filter((s) => lc(s.address) === addr))
          await sendOnce(a, `ca|${addr}|${x.date}|${x.type}`, `Icarius: ${h.symbol} ${x.type} on ${x.date}`, `${x.type === "dividend" ? `About $${x.dividendPerShare} a share, reinvested into the token through the multiplier.` : `Ratio ${x.ratio?.join(" for ")}: the multiplier changes, your balance does not.`} troya.codes/stocks`, 7 * 86400e3);
      }
      const g = await guardian(a, 1.3).catch(() => null);
      for (const l of g?.loans || []) {
        if (l.health == null || l.health >= LOAN_ALERT) continue;
        const fix = (l.options || []).filter((o) => o.rehearsal === "passed").map((o) => o.label).join(" or ") || (l.options || []).map((o) => o.label).join(" or ");
        await sendOnce(a, `loan|${l.marketId}`, `Icarius Guardian: your ${l.symbol} loan is at health ${l.health.toFixed(2)}`,
          `Liquidation starts at 1.00 (around $${l.liquidationPriceUsd?.toFixed(2)} per ${l.symbol}). Smallest fix back to 1.30: ${fix || "none found"}. Rehearsed and ready to sign: troya.codes/icarius?wallet=${a}`, 12 * 3600e3);
      }
    }
  } catch (e) { console.warn("[icarius] alerts", e.message); }
  finally { alertBusy = false; }
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/icarius", async () => {
    const [prem, d] = await Promise.all([premiums().catch(() => null), store.readJson(FILE, {})]);
    const toks = Object.values(d.snap?.tokens || {});
    return {
      premiums: prem, checkedAt: d.snap?.at || null, watchingSince: d.since || d.snap?.at || null,
      switches: {
        powers: POWERS,
        beacons: d.snap?.beacons || {},
        pausedNow: toks.filter((t) => t.paused || t.tokenPaused).map((t) => t.symbol),
        oraclePausedNow: toks.filter((t) => t.oraclePaused).map((t) => t.symbol),
        // every session reads "<session> tradable" today; anything else (halted, closing only, unknown) is listed
        notTradable: toks.filter((t) => t.trading && String(t.trading).split(", ").some((x) => !/ tradable$/.test(x))).map((t) => ({ symbol: t.symbol, trading: t.trading })),
        multiplierPending: toks.filter((t) => t.newMultiplier && t.newMultiplier !== "0" && t.newMultiplier !== t.multiplier).map((t) => ({ symbol: t.symbol, next: Number(t.newMultiplier) / 1e18, at: Number(t.effectiveAt) ? new Date(Number(t.effectiveAt) * 1000).toISOString() : null })),
        tokens: toks.length,
      },
      changes: (d.changes || []).slice(0, 60),
      note: "Premium: the pool price against Chainlink's Robinhood feed for the same token (24/7 where Chainlink runs one). Switches are read on chain every 10 minutes, with Robinhood's trading status; a change is kept with the time it was seen.",
    };
  }, { weight: 1, perMin: 60 });
  r.get("/api/icarius/guardian", ({ query }) => guardian(query.wallet, query.target), { weight: 3, perMin: 20 });
  r.get("/api/icarius/alerts", async ({ req }) => {
    // a visitor who is not signed in gets a plain answer, not a 401 (the page asks on every load)
    const { getSession } = await import("./auth.mjs");
    const s = getSession(req);
    if (!s) return { signedIn: false, on: false };
    const d = await store.readJson(FILE, {});
    return { signedIn: true, wallet: s.address, on: !!d.alerts?.[lc(s.address)]?.on };
  }, { weight: 1 });
  r.post("/api/icarius/alerts", async ({ req, body }) => {
    const { requireSession } = await import("./auth.mjs");
    const s = requireSession(req);
    const on = !!body?.on;
    await store.update(FILE, {}, (d) => { d.alerts ||= {}; d.alerts[lc(s.address)] = { on, at: Date.now() }; return d; });
    const who = `${s.address.slice(0, 6)}…${s.address.slice(-4)}`;
    return { on, wallet: s.address, note: on ? `Icarius alerts are on for ${who}: the Troya inbox, and your Telegram chat if it is linked.` : `Icarius alerts are off for ${who}.` };
  }, { weight: 1, perMin: 10 });
  setTimeout(() => snapTick().catch(() => {}), 60_000).unref?.();
  setInterval(() => snapTick().catch(() => {}), 10 * 60_000).unref?.();
  setInterval(() => alertTick().catch(() => {}), 15 * 60_000).unref?.();
}

export const _test = { planFor, diff, rehearse, morphoI, stockI, setStore: (s) => { store = s; } };
