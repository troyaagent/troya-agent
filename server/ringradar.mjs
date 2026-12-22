// V7 F31 Ring Radar: catches rigged Pons launches before you buy.
// The pattern The Block traced on Robinhood Chain (27 Sep 2026): the creator frees up to 32 wallets from the Pons snipe tax
// in the launch itself, a bundler buys for all of them within a few blocks, and the creator plus those wallets end up holding
// most of the supply, then sell into the first real buyers. Ring Radar reads that straight from the chain:
//   · the snipe-tax exemption list, decoded from the launch call (direct factory call, PonsV2LaunchAndBuy, or any router,
//     found by tracing the transaction)
//   · bundle buys in the first seconds: one transaction delivering curve tokens to many wallets, and which contract sent it
//   · how much of the supply the exempt and bundled wallets still hold now
//   · bundler contracts reused across launches, and coins launched with the same name or ticker shortly before (decoys)
// Verdicts are "red", "amber" or "clear", with plain reasons. Alerts only: nothing here trades.
//   GET /api/ring/:token     the radar for one Pons coin (cached 10 min)
//   GET /api/ring            recent results and the bundler contracts seen on more than one launch
import { createRequire } from "node:module";
import { Interface, getAddress, isAddress, formatUnits, zeroPadValue, id as keccakId } from "ethers";
import { rpc, ADDR, CHAINS, ponsState } from "./robinhood.mjs";
import { HttpError } from "./api.mjs";

const require = createRequire(import.meta.url);
const fi = new Interface(require("./abi/pons-v2-factory.json").abi);
const li = new Interface(require("./abi/pons-v2-launchandbuy.json").abi);
const LAUNCH_AND_BUY = "0xe33e9e479df8802cb0866d5d05258bec4cf62948";
const LAUNCH_TOPIC = "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607";
// Pons v3 (2 Dec 2026): TokenLaunchedInstant(token, deployer, pairToken indexed; configId, positionId, startTick) on the v3
// factory. No curve and no exemption list: the first buys come out of the Uniswap v4 PoolManager
const LAUNCH_TOPIC_V3 = "0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331";
const T_TRANSFER = keccakId("Transfer(address,address,uint256)");
const ERC20 = new Interface(["function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)", "function name() view returns (string)"]);
const FILE = "ringradar.json";
const WINDOW = 120;                       // blocks after the launch read as "the first seconds" (~12 s at ~0.1 s blocks)
const ZERO = "0x0000000000000000000000000000000000000000";
const lc = (s) => String(s || "").toLowerCase();
const hex = (n) => "0x" + n.toString(16);
const pct = (a, b) => (b > 0n ? Number((a * 10_000n) / b) / 100 : 0);
let store = null;
const memo = new Map();                   // token → { at, res }

/* ---------- the launch call and its exemption list ---------- */
function decodeLaunch(to, input) {
  const sel = String(input || "").slice(0, 10);
  const pick = (params, exemptions, extra = {}) => ({ name: params?.name ?? params?.[0] ?? null, symbol: params?.symbol ?? params?.[1] ?? null,
    creatorFeeRecipient: params?.creatorFeeRecipient ?? params?.[5] ?? null, exemptions: [...(exemptions || [])].map(lc), ...extra });
  try {
    if (lc(to) === lc(ADDR.ponsFactoryV3)) return pick(null, [], { via: "factory v3" });
    if (lc(to) === lc(ADDR.ponsFactory)) {
      if (sel === fi.getFunction("0xa72101af").selector) { const d = fi.decodeFunctionData("0xa72101af", input); return pick(d[0], d[3], { via: "factory" }); }
      if (sel === "0xd6a0eef5") { const d = fi.decodeFunctionData("0xd6a0eef5", input); return pick(d[0], d[4], { via: "factory (for)", deployer: lc(d[3]) }); }
      if (sel === "0xf35abbcf") { const d = fi.decodeFunctionData("0xf35abbcf", input); return pick(d[0], [], { via: "factory" }); }
    }
    if (lc(to) === LAUNCH_AND_BUY && sel === li.getFunction("launchAndBuy").selector) {
      const d = li.decodeFunctionData("launchAndBuy", input);
      return pick(d[0], d[6], { via: "PonsV2LaunchAndBuy", firstBuyRecipient: lc(d[5]) });
    }
  } catch { /* not this shape */ }
  return null;
}
async function traceInner(txHash) {
  const r = await fetch("https://robinhood.drpc.org", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "debug_traceTransaction", params: [txHash, { tracer: "callTracer" }] }), signal: AbortSignal.timeout(25_000) }).then((x) => x.json()).catch(() => null);
  let found = null;
  const walk = (n) => { if (found || !n) return; if (lc(n.to) === lc(ADDR.ponsFactory)) { const d = decodeLaunch(n.to, n.input); if (d) { found = { ...d, via: `router ${getAddress(n.from)}` }; return; } } (n.calls || []).forEach(walk); };
  walk(r?.result);
  return found;
}
/** One Pons launch call, decoded (V8 dev side wallets reads the wallets the dev freed from the snipe tax, and where the
 *  first buy went): { via, deployer, creator, exemptions, firstBuyRecipient, from }. A launch never changes: cache it. */
export async function launchCall(txHash) {
  const tx = await rpc("robinhood", "eth_getTransactionByHash", [txHash], { timeoutMs: 15_000 });
  if (!tx) return null;
  const d = decodeLaunch(tx.to, tx.input) || (await traceInner(txHash));
  return { via: d?.via || null, deployer: lc(d?.deployer || tx.from), creator: lc(d?.creatorFeeRecipient), exemptions: [...new Set((d?.exemptions || []).filter((w) => w && w !== ZERO))],
    firstBuyRecipient: d?.firstBuyRecipient && d.firstBuyRecipient !== ZERO ? lc(d.firstBuyRecipient) : null, from: lc(tx.from), decoded: !!d };
}
// A launch never moves: found ones are kept for good, "not a Pons launch" for 6 hours (2 Dec 2026: every Gate and check of a
// stock token or a Uniswap coin walked 60 windows back, up to ~240 Chainstack calls a coin, again every 10 minutes)
const launchMemo = new Map();
export async function findLaunchTx(token) {
  const t = lc(token);
  const m = launchMemo.get(t);
  if (m && (m.res || Date.now() - m.at < m.ttl)) return m.res;
  const st = { sure: false };
  const res = await findLaunchTxRead(t, st);
  // "none" is kept 6 hours only when Blockscout answered and the RPC window read cleanly; otherwise 10 minutes
  launchMemo.set(t, { at: Date.now(), res, ttl: st.sure ? 6 * 3600_000 : 10 * 60_000 });
  if (launchMemo.size > 20_000) launchMemo.delete(launchMemo.keys().next().value);
  return res;
}
async function findLaunchTxRead(token, st = {}) {
  // any age: Blockscout PRO's log index finds the TokenLaunched log in one call (Xivor, 24 Nov 2026: every Pons coin, not only
  // the last two days); without the key, or when it does not answer, the RPC search below covers the last ~2 days
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  let bsSaidNone = false;
  if (key) {
    const u = `https://api.blockscout.com/4663/api?module=logs&action=getLogs&address=${ADDR.ponsFactory}&topic0=${LAUNCH_TOPIC}&topic1=${zeroPadValue(token, 32).toLowerCase()}&topic0_1_opr=and&fromBlock=0&toBlock=latest&apikey=${key}`;
    const j = await fetch(u, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => null);
    const g = Array.isArray(j?.result) ? j.result[0] : null;
    if (g?.transactionHash) return { tx: g.transactionHash, block: Number(BigInt(g.blockNumber)) };
    const u3 = `https://api.blockscout.com/4663/api?module=logs&action=getLogs&address=${ADDR.ponsFactoryV3}&topic0=${LAUNCH_TOPIC_V3}&topic1=${zeroPadValue(token, 32).toLowerCase()}&topic0_1_opr=and&fromBlock=0&toBlock=latest&apikey=${key}`;
    const j3 = await fetch(u3, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => null);
    const g3 = Array.isArray(j3?.result) ? j3.result[0] : null;
    if (g3?.transactionHash) return { tx: g3.transactionHash, block: Number(BigInt(g3.blockNumber)), v3: true };
    // both answered with an empty list: not a Pons launch, except one too new for Blockscout's index (seconds old), which the
    // newest window below still finds
    bsSaidNone = Array.isArray(j?.result) && Array.isArray(j3?.result);
  }
  // the TokenLaunched log carries the coin as topic 1; search back in 30k-block steps (the official RPC's range) up to ~2 days
  const head = Number(BigInt(await rpc("robinhood", "eth_blockNumber", [])));
  const pad = zeroPadValue(token, 32);
  for (let to = head, i = 0; i < (bsSaidNone ? 1 : 60) && to > 0; i++, to -= 30_000) {
    // wide log ranges only work on the official RPC (the mirrors cap them), as Sentry does
    let failed = false;
    const logs = await rpc("robinhood", "eth_getLogs", [{ address: [ADDR.ponsFactory, ADDR.ponsFactoryV3], topics: [[LAUNCH_TOPIC, LAUNCH_TOPIC_V3], pad], fromBlock: hex(Math.max(0, to - 29_999)), toBlock: hex(to) }], { timeoutMs: 20_000, only: CHAINS.robinhood.wide }).catch(() => { failed = true; return []; });
    if (bsSaidNone && !failed) st.sure = true;
    if (logs?.length) return { tx: logs[0].transactionHash, block: Number(BigInt(logs[0].blockNumber)), v3: lc(logs[0].address) === lc(ADDR.ponsFactoryV3) };
  }
  return null;
}

/* ---------- first seconds: who bought, in what bundles ---------- */
async function call(to, data) { return rpc("robinhood", "eth_call", [{ to, data }, "latest"], { timeoutMs: 12_000 }); }
async function balances(token, wallets) {
  const out = new Map();
  // an unread balance is not a zero balance (Polites follow-up, 22 Dec 2026): as 0 it read as "the exempt wallets have
  // already sold" and lowered what the group still holds. One more try after a second, then the whole read is unread (the
  // 503 in ringCheck), never a verdict built on guessed balances
  const one = async (w) => {
    for (let t = 0; t < 2; t++) {
      try { const r = await call(token, ERC20.encodeFunctionData("balanceOf", [w])); return BigInt(r && r !== "0x" ? r : 0); }
      catch (e) { if (e?.name === "RpcError" || (e && "data" in e && !(e instanceof HttpError))) return 0n; if (!t) await new Promise((ok) => setTimeout(ok, 1000)); }
    }
    throw new Error("balanceOf could not be read");
  };
  for (let i = 0; i < wallets.length; i += 25) {
    await Promise.all(wallets.slice(i, i + 25).map(async (w) => { out.set(w, await one(w)); }));
  }
  return out;
}

/** The radar for one Pons coin. launch = { tx, block } when the caller already has the launch log (Sentry does). */
// one read per coin at a time: the Gate's line, Heel and Troya Check all ask for the same launch, often within a second
const inflight = new Map();
export async function ringCheck(token, launch = null) {
  if (!isAddress(String(token || ""))) throw new HttpError(400, "That is not a token address.");
  const t = lc(token);
  const hit = memo.get(t);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.res;
  if (inflight.has(t)) return inflight.get(t);
  // a node that did not answer is a radar that did not look: a 503 that says so, never a bare 502 (Polites, 22 Dec 2026)
  const p = ringRead(token, t, launch).catch((e) => { throw e?.status >= 400 && e.status < 500 ? e : new HttpError(503, "This coin's launch could not be read right now (Robinhood Chain did not answer). Nothing was judged, so this is not a clean result. Try again in a minute."); })
    .finally(() => inflight.delete(t));
  inflight.set(t, p);
  return p;
}
async function ringRead(token, t, launch) {
  const l = launch?.tx ? launch : await findLaunchTx(t);
  if (!l) { const res = { token: getAddress(t), verdict: "unknown", reasons: ["No Pons launch found for this coin, so Ring Radar has nothing to read."], at: Date.now() }; memo.set(t, { at: Date.now(), res }); return res; }
  const tx = await rpc("robinhood", "eth_getTransactionByHash", [l.tx], { timeoutMs: 15_000 });
  let d = decodeLaunch(tx?.to, tx?.input) || (await traceInner(l.tx));
  const v3 = !!l.v3 || lc(tx?.to) === lc(ADDR.ponsFactoryV3);
  const ps3 = v3 ? await ponsState(t).catch(() => null) : null;
  const deployer = lc(d?.deployer || ps3?.deployer || tx?.from);
  const creator = lc(d?.creatorFeeRecipient || ps3?.creatorFeeRecipient);
  const exempt = [...new Set((d?.exemptions || []).filter((w) => w && w !== ZERO))];
  const exemptOthers = exempt.filter((w) => w !== deployer && w !== creator);

  // the curve that sells the coin, then every curve sale in the first seconds
  // a v3 coin has no curve: its first buys are transfers out of the Uniswap v4 PoolManager
  const lt = v3 ? null : await call(ADDR.ponsFactory, fi.encodeFunctionData("getLaunchedToken", [t])).catch(() => null);
  const curve = v3 ? lc(ADDR.poolManager) : lt ? lc(fi.decodeFunctionResult("getLaunchedToken", lt)[0].curve) : null;
  const [supplyHex, symHex] = await Promise.all([call(t, ERC20.encodeFunctionData("totalSupply")), call(t, ERC20.encodeFunctionData("symbol")).catch(() => null)]);
  const supply = BigInt(supplyHex);
  const symbol = d?.symbol || (symHex ? ERC20.decodeFunctionResult("symbol", symHex)[0] : null);
  const logs = await rpc("robinhood", "eth_getLogs", [{ address: t, topics: [T_TRANSFER], fromBlock: hex(l.block), toBlock: hex(l.block + WINDOW) }], { timeoutMs: 20_000 });   // unread first seconds are not "no bundle": the 503 above
  const byTx = new Map();
  for (const g of logs || []) {
    const from = "0x" + g.topics[1].slice(26), to = "0x" + g.topics[2].slice(26);
    if (curve && from !== curve) continue;                                  // only buys from the curve
    if (to === curve || to === ZERO) continue;
    const e = byTx.get(g.transactionHash) || { tx: g.transactionHash, block: Number(BigInt(g.blockNumber)), to: new Map() };
    e.to.set(to, (e.to.get(to) || 0n) + BigInt(g.data));
    byTx.set(g.transactionHash, e);
  }
  // every curve sale to an exempt wallet in the first seconds, bundled or not
  const exemptSet = new Set(exempt);
  let exemptBought = 0n;
  const insiders = new Set([...exempt, deployer, creator].filter(Boolean));
  let insiderBought = 0n;
  for (const e of byTx.values()) for (const [w, a] of e.to) { if (exemptSet.has(w)) exemptBought += a; if (insiders.has(w)) insiderBought += a; }
  const bundles = [];
  for (const e of byTx.values()) {
    if (e.to.size < 3) continue;
    const btx = await rpc("robinhood", "eth_getTransactionByHash", [e.tx], { timeoutMs: 12_000 }).catch(() => null);
    bundles.push({ tx: e.tx, block: e.block, contract: lc(btx?.to), sender: lc(btx?.from), wallets: [...e.to.keys()], amount: [...e.to.values()].reduce((a, b) => a + b, 0n) });
  }
  const bundled = [...new Set(bundles.flatMap((b) => b.wallets))];
  const watch = [...new Set([...exempt, ...bundled, deployer, creator].filter(Boolean))].slice(0, 120);
  const bal = await balances(t, watch);
  const sum = (ws) => ws.reduce((a, w) => a + (bal.get(w) || 0n), 0n);
  const groupHold = sum(watch);
  const exemptHold = sum(exempt);
  const bundleBought = bundles.reduce((a, b) => a + b.amount, 0n);

  // when this coin launched (its launch block's time): the copycat rule compares launches, never the time Ring Radar read them
  // (audit, 29 Nov 2026: "at" was the read time, so the original was flagged whenever a copy was read after it; 5 of 8 ambers)
  const bornMs = await rpc("robinhood", "eth_getBlockByNumber", [hex(l.block), false], { timeoutMs: 12_000 }).then((b) => Number(BigInt(b?.timestamp || 0)) * 1000 || null).catch(() => null);
  // memory across launches: bundler contracts and names
  const st = await store.update(FILE, {}, (s) => {
    s.bundlers ||= {}; s.names ||= {};
    for (const b of bundles) if (b.contract && b.contract !== LAUNCH_AND_BUY) {
      const r = (s.bundlers[b.contract] ||= { launches: [], first: Date.now() });
      if (!r.launches.includes(t)) r.launches = [t, ...r.launches].slice(0, 50);
    }
    const key = lc(symbol || "").trim();
    if (key) { s.names[key] = [{ token: t, at: Date.now(), born: bornMs, deployer }, ...(s.names[key] || []).filter((x) => x.token !== t)].slice(0, 20); }
    return s;
  });
  const reused = bundles.map((b) => b.contract).filter((c) => (st.bundlers?.[c]?.launches?.length || 0) >= 2);
  // a decoy is a same-name coin that launched up to 48 hours BEFORE this one (this coin may be the copy); the oldest is never
  // flagged, and a remembered coin with no launch time is not counted
  const decoys = bornMs ? (st.names?.[lc(symbol || "").trim()] || []).filter((x) => x.token !== t && x.born && x.born < bornMs && bornMs - x.born < 48 * 3600_000) : [];

  const reasons = [];
  const holdPct = pct(groupHold, supply), exemptPct = pct(exemptHold, supply), bundlePct = pct(bundleBought, supply);
  if (exemptOthers.length) reasons.push(`${exemptOthers.length} wallet${exemptOthers.length > 1 ? "s" : ""} besides the dev ${exemptOthers.length > 1 ? "were" : "was"} freed from the snipe tax in the launch itself`);
  const exemptBoughtPct = pct(exemptBought, supply);
  if (exemptBought > 0n) reasons.push(`the exempt wallets bought ${exemptBoughtPct}% of the supply in the first seconds${exemptHold < exemptBought ? ` and have already sold ${pct(exemptBought - exemptHold, exemptBought)}% of it` : ""}`);
  if (bundles.length) reasons.push(`${bundles.length} bundle buy${bundles.length > 1 ? "s" : ""} in the first seconds bought ${bundlePct}% of the supply for ${bundled.length} wallets`);
  if (reused.length) reasons.push(`the bundler contract ${getAddress(reused[0]).slice(0, 10)}… was also used on ${st.bundlers[reused[0]].launches.length - 1} other launch${st.bundlers[reused[0]].launches.length > 2 ? "es" : ""}`);
  if (decoys.length) reasons.push(`${decoys.length} other coin${decoys.length > 1 ? "s" : ""} named $${symbol} launched in the 48 hours before this one`);
  if (watch.length > 1 && holdPct >= 10) reasons.push(`the dev, the exempt and the bundled wallets still hold ${holdPct}% of the supply`);

  let verdict = "clear";
  // red needs the exemptions to have been used (bought) or the group to sit on the supply; a long list alone is amber
  if ((exemptOthers.length >= 8 && (exemptBoughtPct >= 25 || holdPct >= 40)) || (reused.length && bundlePct >= 20) || (bundlePct >= 40 && holdPct >= 40)) verdict = "red";
  else if (exemptOthers.length >= 4 || exemptBoughtPct >= 10 || bundlePct >= 20 || reused.length || decoys.length || holdPct >= 30) verdict = "amber";
  if (exemptOthers.length >= 4 && exemptBought === 0n) reasons.push("none of the exempt wallets bought in the first seconds");
  if (!reasons.length) reasons.push("No exempt wallets beyond the dev, no bundle buys in the first seconds, no reused bundler and no same-name coins seen.");

  const res = {
    token: getAddress(t), symbol, verdict, reasons, at: Date.now(),
    launch: { tx: l.tx, block: l.block, via: d?.via || "unknown", deployer: deployer ? getAddress(deployer) : null },
    exemptions: { count: exempt.length, besidesDev: exemptOthers.length, wallets: exempt.slice(0, 32).map((w) => getAddress(w)), boughtPct: pct(exemptBought, supply), holdPct: exemptPct },
    insidersFirstBlocksPct: pct(insiderBought, supply),                    // the dev, the fee recipient and the exempt wallets, first ~120 blocks
    bundles: bundles.slice(0, 10).map((b) => ({ tx: b.tx, block: b.block, contract: b.contract ? getAddress(b.contract) : null, wallets: b.wallets.length, pctOfSupply: pct(b.amount, supply) })),
    groupHoldPct: holdPct, reusedBundlers: reused.map((c) => getAddress(c)), decoys: decoys.slice(0, 5).map((x) => ({ token: getAddress(x.token), at: x.at })),
  };
  memo.set(t, { at: Date.now(), res });
  await store.update(FILE, {}, (s) => { s.recent = [{ token: t, symbol, verdict, at: res.at, reasons: reasons.slice(0, 2) }, ...(s.recent || []).filter((x) => x.token !== t)].slice(0, 300); return s; }).catch(() => {});
  if (verdict !== "clear") import("./seal.mjs").then((m) => m.seal("ring", res.token, res, verdict)).catch(() => {});
  return res;
}

/** Ring Radar flags in The Assay's shape, from the cache only (never computes), for the Gate API and the app. */
/** One Troya Gate line for a Pons coin (Xivor, 24 Nov 2026): how many snipe-tax exemptions were set at launch and how much of
 *  the supply the dev plus those wallets took in the first blocks, flagged above Ring Radar's thresholds. A red launch fails
 *  the Gate for a buy; a sell is never blocked by it. Waits at most waitMs; a slow first read keeps going and fills the cache. */
export async function gateLine(token, { selling = false, waitMs = 6000 } = {}) {
  const run = ringCheck(token).catch(() => null);
  const res = await Promise.race([run, new Promise((r) => setTimeout(() => r("slow"), waitMs).unref?.())]);
  if (res === "slow") return { name: "Launch ring", status: "warn", detail: "Ring Radar is still reading this launch (exempt wallets, first-block buys). Check again in a minute." };
  if (!res || res.verdict === "unknown") return null;
  const ex = res.exemptions || {};
  const nums = `${ex.count || 0} snipe-tax exempt wallet${ex.count === 1 ? "" : "s"} set at launch (${ex.besidesDev || 0} besides the dev); the dev and exempt wallets bought ${res.insidersFirstBlocksPct ?? ex.boughtPct ?? 0}% of the supply in the first blocks${res.groupHoldPct ? ` and they still hold ${res.groupHoldPct}%` : ""}`;
  if (res.verdict === "clear") return { name: "Launch ring", status: "pass", detail: `${nums}. No ring pattern.` };
  const why = (res.reasons || []).slice(0, 2).join("; ");
  if (res.verdict === "red") return { name: "Launch ring", status: selling ? "warn" : "fail", detail: `Rigged launch pattern: ${nums}. ${why}${selling ? ". Selling is still allowed" : ""}.` };
  return { name: "Launch ring", status: "warn", detail: `Needs a closer look: ${nums}. ${why}.` };
}
/** Troya Check (check.mjs): the last finished radar for a coin from the cache only (never reads), or null. */
export function ringCached(token) { const hit = memo.get(lc(token)); return hit && Date.now() - hit.at < 10 * 60_000 ? hit.res : null; }
export function ringFlags(token) {
  const hit = memo.get(lc(token));
  if (!hit || hit.res.verdict === "clear" || hit.res.verdict === "unknown") return [];
  return [{ key: "ring", level: hit.res.verdict === "red" ? "red" : "amber", title: hit.res.verdict === "red" ? "Ring Radar: rigged launch pattern" : "Ring Radar: launch needs a closer look", detail: hit.res.reasons.slice(0, 3).join("; ") }];
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/ring/:token", async ({ params }) => ringCheck(params.token), { weight: 2, perMin: 30 });
  r.get("/api/ring", async () => {
    const s = await store.readJson(FILE, {});
    const reused = Object.entries(s.bundlers || {}).filter(([, v]) => v.launches.length >= 2).sort((a, b) => b[1].launches.length - a[1].launches.length).slice(0, 20)
      .map(([c, v]) => ({ contract: getAddress(c), launches: v.launches.length, latest: v.launches.slice(0, 5).map((x) => getAddress(x)) }));
    return { name: "Troya Ring Radar", recent: (s.recent || []).slice(0, 50), reusedBundlers: reused };
  }, { weight: 1 });
}
