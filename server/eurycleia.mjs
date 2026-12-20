// F83 Eurycleia (V11 Penelope, 21 Dec 2026): lifetime profit and loss, one ledger.
// Eurycleia, Odysseus's old nurse, knew him after twenty years by the scar on his leg. This ledger remembers every lot the
// same way: what each coin cost when it came in, what it brought when it left, and what it is worth now.
//
//   GET /api/eurycleia/:wallet   one wallet's lifetime P&L. Read only: nothing is signed or sent.
//
// v1 covers:
//   · Robinhood Chain: every token the wallet traded, as FIFO lots in ETH terms. A buy is a transaction where tokens came in
//     and ETH, WETH or USDG went out (USDG counted at that day's ETH price); a sell is the reverse. Realized P&L = what a
//     sale brought minus the cost of the lots it closed, also in USD at the ETH price of the sale's day (Hyperliquid daily
//     candle). Unrealized = what is still held, at today's price, minus the cost of its lots. Gas is listed apart.
//   · Tokens that arrived without ETH, WETH or USDG leaving the wallet (airdrops, transfers from your own other wallets,
//     bridges) are lots of unknown cost: they are never counted as profit, and what they bring when sold is shown apart.
//   · Token for token swaps carry the cost of what left into what came in (no profit is invented at the swap).
//   · Staking: $TROYA sent to TroyaStake is still yours (its lots stay, marked staked); ETH the contract pays out is income.
//   · Troya Index: a deposit is a buy of TIDX at the ETH paid, a redeem is a sale (what came back in ETH, WETH or USDG; basket
//     tokens that come back carry the rest of the cost).
//   · Stock tokens: dividends and splits move the ERC-8056 multiplier, never your balance, so they are already inside the
//     token's price; each stock row shows its multiplier.
//   · Hyperliquid: closed P&L, trading fees and funding from the account's whole fill and funding history, plus the open
//     positions' unrealized P&L.
// Next (said on the page, not computed): Base and Arbitrum, cost in USD at the moment of each trade, gas per trade.
//
// Data: Blockscout PRO (the wallet's token transfers, transactions and internal transfers), read once and kept per wallet in
// data/eurycleia/<wallet>.json, then only the newer pages on the next read. The key is throttled (its credits ran out, Dec
// 2026), so this module paces its own calls and waits on a 429 instead of using market.mjs's client, whose breaker would pause
// holder counts for everyone for 30 minutes. A history that cannot be read is said plainly (503, or "stale" with the time of
// the last full read): never an empty ledger that looks clean.
import { isAddress, getAddress } from "ethers";
import { HttpError } from "./api.mjs";

const BS = "https://api.blockscout.com/4663/api/v2";
const STAKE = "0x1c867c13bd950a90ab75158c1c45061837aa02d2";
const TIDX = "0x6bf23c990602254ba066d3ffa4fa1598425ee279";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";
const ZERO = "0x0000000000000000000000000000000000000000";
const BRIDGE = /bridge|across|spokepool|relay|lifi|li\.fi|stargate|socket|orbiter|layerzero|inbox|outbox|gateway/i;
const MAX_PAGES = 120;                 // 50 items a page, per list: a wallet with more history is read as "partial"
const TINY = 1e-9;                     // ETH: anything smaller is dust, not a payment
const lc = (s) => String(s || "").toLowerCase();
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const qs = (p) => (p ? "&" + new URLSearchParams(Object.entries(p).map(([k, v]) => [k, String(v)])).toString() : "");
let store = null;

/* ---------- Blockscout, paced: one call at a time, 400 ms apart, a 429 waits and asks again ---------- */
let lane = Promise.resolve(), last = 0;
function bs(path) {
  const run = lane.then(async () => {
    const key = process.env.BLOCKSCOUT_API_KEY || "";
    if (!key) throw new Error("no Blockscout key on this server");
    for (let t = 0; t < 6; t++) {
      const wait = Math.max(0, last + 400 - Date.now()); if (wait) await sleep(wait);
      last = Date.now();
      const r = await fetch(BS + path, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) }).catch((e) => ({ ok: false, status: 0, e }));
      if (r.status === 429 || r.status === 0) { await sleep(900 * (t + 1) + Math.random() * 500); continue; }
      if (!r.ok) throw new Error(`Blockscout ${r.status}`);
      return r.json();
    }
    throw new Error("Blockscout kept refusing (429)");
  });
  lane = run.catch(() => {});
  return run;
}
// newest first, until an item older than `stop` (a block already kept) or the end; items in the kept block are read again
async function pages(path, stop) {
  const items = []; let next = null, n = 0, done = false;
  do {
    const r = await bs(`${path}${path.includes("?") ? "" : "?"}${qs(next)}`);
    for (const x of r?.items || []) { if (stop != null && Number(x.block_number) < stop) { done = true; break; } items.push(x); }
    next = r?.next_page_params || null;
  } while (!done && next && ++n < MAX_PAGES);
  return { items, complete: done || !next };
}

/* ---------- the wallet's history, kept and topped up ---------- */
const nameOf = (x) => x?.name || x?.implementations?.[0]?.name || null;
const cTransfer = (x) => ({ h: lc(x.transaction_hash), b: Number(x.block_number), ts: x.timestamp ? Date.parse(x.timestamp) : null, li: x.log_index ?? null,
  t: lc(x.token?.address_hash || x.token?.address), sym: String(x.token?.symbol || "?").replace(/\s•.*$/, ""), dec: Number(x.total?.decimals ?? x.token?.decimals ?? 18),
  type: x.token?.type || null, from: lc(x.from?.hash), to: lc(x.to?.hash), fromName: nameOf(x.from), toName: nameOf(x.to), v: String(x.total?.value ?? "0") });
const cTx = (x) => ({ h: lc(x.hash), b: Number(x.block_number), ts: x.timestamp ? Date.parse(x.timestamp) : null, from: lc(x.from?.hash), to: lc(x.to?.hash),
  toName: nameOf(x.to), fromName: nameOf(x.from), v: String(x.value ?? "0"), ok: x.status === "ok" || x.result === "success", fee: String(x.fee?.value ?? "0") });
const cInt = (x) => ({ h: lc(x.transaction_hash), b: Number(x.block_number), i: x.index ?? null, from: lc(x.from?.hash), to: lc(x.to?.hash),
  fromName: nameOf(x.from), v: String(x.value ?? "0"), ok: x.success !== false });
const keyT = (x) => `${x.h}:${x.li}`, keyX = (x) => x.h, keyI = (x) => `${x.h}:${x.i}:${x.from}:${x.to}:${x.v}`;
function merge(old, fresh, key) {
  const m = new Map(old.map((x) => [key(x), x]));
  for (const x of fresh) m.set(key(x), x);
  return [...m.values()].sort((p, q) => p.b - q.b);
}
const ledgerFile = (a) => `eurycleia/${a}.json`;
async function readHistory(a, { maxAgeMs = 3 * 60_000 } = {}) {
  const kept = store ? await store.readJson(ledgerFile(a), null) : null;
  if (kept && Date.now() - (kept.at || 0) < maxAgeMs) return { ...kept, stale: false };
  const stop = kept?.head ?? null;
  try {
    const t = await pages(`/addresses/${a}/token-transfers?type=ERC-20,ERC-8056`, stop);
    const x = await pages(`/addresses/${a}/transactions?x=1`, stop);
    const i = await pages(`/addresses/${a}/internal-transactions?x=1`, stop);
    const fresh = {
      v: 1, wallet: a, at: Date.now(),
      transfers: merge(kept?.transfers || [], t.items.map(cTransfer), keyT),
      txs: merge(kept?.txs || [], x.items.map(cTx), keyX),
      internals: merge(kept?.internals || [], i.items.map(cInt), keyI),
      // a first read that stopped at MAX_PAGES stays partial until a later read reaches the start
      complete: (kept ? kept.complete !== false : true) && t.complete && x.complete && i.complete,
    };
    fresh.head = Math.max(0, ...fresh.transfers.map((y) => y.b), ...fresh.txs.map((y) => y.b), ...fresh.internals.map((y) => y.b));
    if (store) await store.writeJson(ledgerFile(a), fresh).catch(() => {});
    return { ...fresh, stale: false };
  } catch (e) {
    if (kept) return { ...kept, stale: true, staleWhy: e.message };
    throw new HttpError(503, "This wallet's history could not be read right now (the explorer data source is busy). Nothing was counted, so this is not an empty ledger. Try again in a minute.");
  }
}

/* ---------- prices: ETH by day (Hyperliquid daily candles), tokens now (Troya's portfolio read), stock multipliers ---------- */
let ethDays = null;
async function ethByDay() {
  if (ethDays && Date.now() - ethDays.at < 3600_000) return ethDays;
  const { hlInfo } = await import("./hl.mjs");
  const rows = await hlInfo({ type: "candleSnapshot", req: { coin: "ETH", interval: "1d", startTime: Date.parse("2025-01-01"), endTime: Date.now() } }, { timeout: 15_000 });
  const days = (Array.isArray(rows) ? rows : []).map((c) => [Number(c.t), Number(c.c)]).filter(([t, c]) => t && c).sort((p, q) => p[0] - q[0]);
  ethDays = { at: Date.now(), days };
  return ethDays;
}
function priceOn(days, ts, fallback) {
  if (!days?.length || !ts) return fallback;
  let lo = 0, hi = days.length - 1, best = null;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (days[m][0] <= ts) { best = days[m][1]; lo = m + 1; } else hi = m - 1; }
  return best ?? days[0][1];
}
const local = (path) => fetch(`http://127.0.0.1:${process.env.PORT || 9270}${path}`, { signal: AbortSignal.timeout(30_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

/* ---------- the ledger ---------- */
function newRow(t, sym, type) {
  return { token: t, symbol: sym, stock: type === "ERC-8056", lots: [], buys: 0, sells: 0, boughtQty: 0, soldQty: 0, costEth: 0, proceedsEth: 0,
    realizedEth: 0, realizedUsd: 0, receivedQty: 0, sentQty: 0, unknownSoldQty: 0, unknownProceedsEth: 0, swapsIn: 0, swapsOut: 0, stakedQty: 0, gap: 0 };
}
// close `qty` from the oldest lots: { basis (known cost of the closed part), knownQty, unknownQty }; more than the ledger holds
// (history read too short, or coins this wallet never received in the history read) counts as unknown and flags a gap
function closeLots(row, qty) {
  let left = qty, basis = 0, knownQty = 0, unknownQty = 0;
  while (left > 1e-18 && row.lots.length) {
    const lot = row.lots[0], take = Math.min(left, lot.qty);
    if (lot.cost == null) unknownQty += take; else { basis += lot.cost * (take / lot.qty); knownQty += take; lot.cost -= lot.cost * (take / lot.qty); }
    lot.qty -= take; left -= take;
    if (lot.qty <= 1e-18) row.lots.shift();
  }
  if (left > 1e-12) { unknownQty += left; row.gap += left; }
  return { basis, knownQty, unknownQty };
}

function compute(a, H, { days, ethUsdNow }) {
  const groups = new Map();
  const g = (h, b, ts) => { let x = groups.get(h); if (!x) { x = { h, b, ts, eth: 0, gas: 0, weth: 0, usdg: 0, fromStake: 0, tokens: new Map(), stake: new Map(), names: new Set() }; groups.set(h, x); } if (ts && !x.ts) x.ts = ts; return x; };
  for (const x of H.txs) {
    const e = g(x.h, x.b, x.ts);
    if (x.from === a) e.gas += Number(BigInt(x.fee || "0")) / 1e18;
    if (!x.ok) continue;
    const v = Number(BigInt(x.v || "0")) / 1e18;
    if (x.from === a) e.eth -= v;
    if (x.to === a) e.eth += v;
    for (const n of [x.toName, x.fromName]) if (n) e.names.add(n);
  }
  for (const x of H.internals) {
    if (!x.ok) continue;
    const e = g(x.h, x.b, null), v = Number(BigInt(x.v || "0")) / 1e18;
    if (x.from === a) e.eth -= v;
    if (x.to === a) { e.eth += v; if (x.from === STAKE) e.fromStake += v; }
    if (x.fromName) e.names.add(x.fromName);
  }
  for (const x of H.transfers) {
    const e = g(x.h, x.b, x.ts);
    const amt = Number(BigInt(x.v || "0")) / 10 ** x.dec, sign = x.to === a ? 1 : x.from === a ? -1 : 0;
    if (!sign || x.from === x.to) continue;
    const other = sign > 0 ? x.from : x.to;
    for (const n of [x.fromName, x.toName]) if (n) e.names.add(n);
    if (x.t === WETH) { e.weth += sign * amt; continue; }
    if (x.t === USDG) { e.usdg += sign * amt; continue; }
    if (other === STAKE) { const st = e.stake.get(x.t) || { d: 0, sym: x.sym, type: x.type }; st.d += sign * amt; e.stake.set(x.t, st); continue; }
    const cur = e.tokens.get(x.t) || { d: 0, sym: x.sym, type: x.type };
    cur.d += sign * amt; e.tokens.set(x.t, cur);
  }

  const rows = new Map();
  const row = (t, sym, type) => { let r = rows.get(t); if (!r) { r = newRow(t, sym, type); rows.set(t, r); } return r; };
  const totals = { gasEth: 0, stakingRewardsEth: 0, realizedEth: 0, realizedUsd: 0, unknownProceedsEth: 0 };
  const counts = { transactions: 0, buys: 0, sells: 0, swaps: 0, received: 0, sent: 0, staking: 0, ethMoves: 0, bridgeMoves: 0 };
  const order = [...groups.values()].sort((p, q) => p.b - q.b || (p.ts || 0) - (q.ts || 0));
  for (const e of order) {
    counts.transactions++;
    totals.gasEth += e.gas;
    const px = priceOn(days, e.ts, ethUsdNow);
    if (e.fromStake > TINY) { totals.stakingRewardsEth += e.fromStake; e.eth -= e.fromStake; }
    for (const [t, st] of e.stake) { const r = row(t, st.sym, st.type); r.stakedQty += -st.d; counts.staking++; }     // sent to the stake contract: still yours, lots stay
    // what the wallet paid in ETH terms (positive) or received (negative), the stablecoin at that day's ETH price
    const paid = -e.eth - e.weth + (px ? -e.usdg / px : 0);
    const movers = [...e.tokens.entries()].filter(([, v]) => Math.abs(v.d) > 1e-18);
    if (!movers.length) {
      if (Math.abs(e.eth) > TINY || Math.abs(e.weth) > TINY || Math.abs(e.usdg) > 1e-6) { counts.ethMoves++; if ([...e.names].some((n) => BRIDGE.test(n))) counts.bridgeMoves++; }
      continue;
    }
    const ins = movers.filter(([, v]) => v.d > 0), outs = movers.filter(([, v]) => v.d < 0);
    const realize = (r, proceeds, closed, ts) => {
      const total = closed.knownQty + closed.unknownQty || 1;
      const known = proceeds * (closed.knownQty / total), unknown = proceeds - known;
      const pnl = known - closed.basis;
      r.realizedEth += pnl; r.realizedUsd += pnl * (px || 0); r.proceedsEth += proceeds; r.unknownSoldQty += closed.unknownQty; r.unknownProceedsEth += unknown;
      totals.realizedEth += pnl; totals.realizedUsd += pnl * (px || 0); totals.unknownProceedsEth += unknown;
    };
    if (movers.length === 1) {
      const [t, v] = movers[0], r = row(t, v.sym, v.type), qty = Math.abs(v.d);
      if (v.d > 0) {
        if (paid > TINY) { r.lots.push({ qty, cost: paid, ts: e.ts }); r.buys++; r.boughtQty += qty; r.costEth += paid; counts.buys++; }
        else { r.lots.push({ qty, cost: null, ts: e.ts }); r.receivedQty += qty; counts.received++; }
      } else {
        const closed = closeLots(r, qty);
        if (-paid > TINY) { r.sells++; r.soldQty += qty; realize(r, -paid, closed, e.ts); counts.sells++; }
        else { r.sentQty += qty; counts.sent++; }
      }
      continue;
    }
    // several tokens in one transaction: swaps, baskets, index deposits and redeems (or a batch of airdrops)
    if (!outs.length && paid <= TINY) counts.received++; else counts.swaps++;
    let basisOut = 0;
    const closedOut = outs.map(([t, v]) => { const r = row(t, v.sym, v.type); const c = closeLots(r, Math.abs(v.d)); r.swapsOut++; basisOut += c.basis; return { r, c, qty: Math.abs(v.d) }; });
    if (!ins.length) {
      // several tokens out for ETH, WETH or USDG: the proceeds split by the cost each closed (by quantity when none is known)
      const proceeds = Math.max(0, -paid), byBasis = basisOut > 0;
      const qtyAll = closedOut.reduce((s, x) => s + x.qty, 0) || 1;
      for (const x of closedOut) { const share = byBasis ? x.c.basis / basisOut : x.qty / qtyAll; if (proceeds > TINY) { x.r.sells++; x.r.soldQty += x.qty; realize(x.r, proceeds * share, x.c, e.ts); } else x.r.sentQty += x.qty; }
      continue;
    }
    // what came in carries the cost of what left plus what was paid; only a value that goes below zero is realized
    const value = basisOut + paid;
    const cost = value > 0 ? value : 0;
    if (value < -TINY && closedOut.length) { const r = closedOut[0].r; r.realizedEth += -value; r.realizedUsd += -value * (px || 0); totals.realizedEth += -value; totals.realizedUsd += -value * (px || 0); }
    const known = outs.length ? closedOut.every((x) => x.c.unknownQty < 1e-12) || paid > TINY : paid > TINY;
    for (const [t, v] of ins) {
      const r = row(t, v.sym, v.type), qty = v.d;
      r.lots.push({ qty, cost: known ? cost / ins.length : null, ts: e.ts }); r.swapsIn++;
      if (!outs.length && paid > TINY) { r.buys++; r.boughtQty += qty; r.costEth += cost / ins.length; }
    }
  }
  return { rows, totals, counts };
}

/* ---------- Hyperliquid: the whole fill and funding history ---------- */
async function hyperliquid(a) {
  const { hlInfo, hlUserState } = await import("./hl.mjs");
  const now = Date.now();
  let fills = [], start = 0;
  for (let k = 0; k < 10; k++) {
    const part = await hlInfo({ type: "userFillsByTime", user: a, startTime: start, endTime: now, aggregateByTime: true }, { timeout: 15_000 });
    if (!Array.isArray(part) || !part.length) break;
    fills = fills.concat(part);
    if (part.length < 2000) break;
    start = Math.max(...part.map((f) => Number(f.time))) + 1;
  }
  let funding = []; start = 0;
  for (let k = 0; k < 10; k++) {
    const part = await hlInfo({ type: "userFunding", user: a, startTime: start, endTime: now }, { timeout: 15_000 });
    if (!Array.isArray(part) || !part.length) break;
    funding = funding.concat(part);
    if (part.length < 500) break;
    start = Math.max(...part.map((f) => Number(f.time))) + 1;
  }
  const st = await hlUserState(a).catch(() => null);
  if (!fills.length && !funding.length && !(st?.accountValue > 0)) return { status: "none", note: "No Hyperliquid activity for this address." };
  const sum = (xs, f) => xs.reduce((s, x) => s + (Number(f(x)) || 0), 0);
  return {
    status: "ok", fills: fills.length,
    realizedUsd: sum(fills, (f) => f.closedPnl), feesUsd: sum(fills.filter((f) => !f.feeToken || f.feeToken === "USDC"), (f) => f.fee),
    fundingUsd: sum(funding, (f) => f.delta?.usdc), unrealizedUsd: st ? st.unrealizedPnl : null, accountValueUsd: st ? st.accountValue : null,
    firstAt: fills.length ? Math.min(...fills.map((f) => Number(f.time))) : null, lastAt: fills.length ? Math.max(...fills.map((f) => Number(f.time))) : null,
    note: "Closed P&L, fees and funding as Hyperliquid reports them, in USD (USDC). Funding received is positive, paid is negative.",
  };
}

/* ---------- the view ---------- */
async function build(a) {
  const [H, prices, hl, desk] = await Promise.all([
    readHistory(a),
    Promise.all([ethByDay().catch(() => null), local(`/api/portfolio/tokens?address=${a}`), local("/api/index")]),
    hyperliquid(a).catch((e) => ({ status: "unread", note: `Hyperliquid could not be read right now (${e.message}). Nothing was counted for it.` })),
    import("./stocks.mjs").then((m) => m.stockDesk()).catch(() => null),
  ]);
  const [eth, port, idx] = prices;
  const ethUsdNow = port?.ethUsd || idx?.nav?.ethUsd || (eth?.days?.length ? eth.days.at(-1)[1] : null);
  const { rows, totals, counts } = compute(a, H, { days: eth?.days || [], ethUsdNow });
  const held = new Map((port?.tokens || []).map((t) => [lc(t.address), t]));
  const mult = new Map((desk?.assets || []).map((s) => [lc(s.address), s.multiplier]));
  let unrealizedEth = 0, unpriced = 0, valueEthAll = 0;
  const tokens = [], received = [];
  for (const r of rows.values()) {
    const h = held.get(r.token);
    let priceUsd = h?.priceUsd ?? null;
    if (r.token === TIDX && idx?.nav?.perTidxUsd != null) priceUsd = idx.nav.perTidxUsd;
    const ledgerQty = r.lots.reduce((s, l) => s + l.qty, 0);
    const onChain = h ? Number(h.amount) || 0 : (port ? 0 : null);
    const holdQty = onChain == null ? ledgerQty : Math.min(ledgerQty, onChain + Math.max(0, r.stakedQty));
    // value the oldest lots still open up to what is really held (FIFO), split into known and unknown cost
    let left = holdQty, basisHeld = 0, knownHeld = 0, unknownHeld = 0;
    for (const l of r.lots) { if (left <= 1e-18) break; const take = Math.min(left, l.qty); if (l.cost == null) unknownHeld += take; else { basisHeld += l.cost * (take / l.qty); knownHeld += take; } left -= take; }
    const priceEth = priceUsd != null && ethUsdNow ? priceUsd / ethUsdNow : null;
    const valueEth = priceEth != null ? knownHeld * priceEth : null;
    const unreal = valueEth != null ? valueEth - basisHeld : null;
    if (unreal != null) unrealizedEth += unreal; else if (knownHeld > 1e-12) unpriced++;
    if (priceEth != null) valueEthAll += (knownHeld + unknownHeld) * priceEth;
    if (!r.buys && !r.sells && !r.swapsIn && !r.swapsOut && Math.max(0, r.stakedQty) < 1e-12) {
      // never bought or sold here: airdrops and transfers, listed apart and never counted as profit
      if (holdQty > 1e-12) received.push({ token: getAddress(r.token), symbol: r.symbol, stock: r.stock, heldQty: holdQty, priceUsd, valueEth: priceEth != null ? holdQty * priceEth : null });
      continue;
    }
    tokens.push({
      token: getAddress(r.token), symbol: r.symbol, stock: r.stock, multiplier: r.stock ? mult.get(r.token) ?? null : null,
      buys: r.buys, sells: r.sells, swaps: r.swapsIn + r.swapsOut, boughtQty: r.boughtQty, soldQty: r.soldQty, receivedQty: r.receivedQty, sentQty: r.sentQty,
      costEth: r.costEth, proceedsEth: r.proceedsEth, realizedEth: r.realizedEth, realizedUsd: r.realizedUsd,
      heldQty: holdQty, stakedQty: Math.max(0, r.stakedQty), heldKnownCostQty: knownHeld, heldUnknownCostQty: unknownHeld, basisHeldEth: basisHeld,
      priceUsd, valueEth, unrealizedEth: unreal, unknownProceedsEth: r.unknownProceedsEth, historyGapQty: r.gap > 1e-9 ? r.gap : 0,
    });
  }
  received.sort((p, q) => (q.valueEth || 0) - (p.valueEth || 0));
  tokens.sort((p, q) => Math.abs(q.realizedEth + (q.unrealizedEth || 0)) - Math.abs(p.realizedEth + (p.unrealizedEth || 0)));
  const hlNet = hl.status === "ok" ? hl.realizedUsd - hl.feesUsd + hl.fundingUsd : null;
  return {
    wallet: getAddress(a), at: Date.now(), status: H.stale ? "stale" : H.complete === false ? "partial" : "ok",
    history: { readAt: H.at, complete: H.complete !== false, stale: !!H.stale, staleWhy: H.staleWhy || null, transactions: counts.transactions },
    ethUsd: ethUsdNow,
    robinhood: {
      realizedEth: totals.realizedEth, realizedUsdAtSale: totals.realizedUsd,
      unrealizedEth: port ? unrealizedEth : null, unrealizedUsd: port && ethUsdNow ? unrealizedEth * ethUsdNow : null, unpricedHeldTokens: unpriced,
      heldValueEth: port ? valueEthAll : null, gasEth: totals.gasEth, gasUsdNow: ethUsdNow ? totals.gasEth * ethUsdNow : null,
      stakingRewardsEth: totals.stakingRewardsEth, unknownCostProceedsEth: totals.unknownProceedsEth, counts, tokens, received: received.slice(0, 40),
      pricesRead: !!port, pricesNote: port ? null : "Today's prices could not be read, so unrealized P&L is left out rather than guessed.",
    },
    hyperliquid: hl.status === "ok" ? { ...hl, netUsd: hlNet } : hl,
    next: ["Base and Arbitrum in the same ledger", "cost in USD at the minute of each trade (today: the ETH price of that day)", "gas counted per trade instead of as one line"],
    method: "Robinhood Chain: FIFO lots in ETH terms from this wallet's own token transfers, transactions and internal transfers (Blockscout). A buy is tokens in with ETH, WETH or USDG out; a sell is the reverse; USDG is counted at that day's ETH price. Tokens that arrived without a payment have no known cost and are never counted as profit; what they brought when sold is listed apart. Swaps carry cost from what left to what came in. $TROYA in TroyaStake stays yours; ETH it pays out is staking income. Stock token dividends and splits are inside the token's price (the multiplier), not in your balance. Gas is one line, not inside each trade. Hyperliquid: closed P&L, fees and funding as Hyperliquid reports them.",
  };
}

const views = new Map(), building = new Map();
export async function eurycleia(wallet) {
  if (!isAddress(String(wallet || ""))) throw new HttpError(400, "Send a wallet address (0x + 40 hex characters).");
  const a = lc(wallet);
  const v = views.get(a);
  if (v && Date.now() - v.at < 3 * 60_000) return v.v;
  let p = building.get(a);
  if (!p) {
    p = build(a).then((out) => { views.set(a, { at: Date.now(), v: out }); if (views.size > 200) views.delete(views.keys().next().value); return out; }).finally(() => building.delete(a));
    building.set(a, p);
  }
  // a first read of a long history takes up to a minute: the page asks again while it runs
  const out = await Promise.race([p, sleep(25_000).then(() => null)]);
  if (out) return out;
  p.catch(() => {});
  return { wallet: getAddress(a), status: "building", note: "Reading this wallet's whole history for the first time. This page asks again by itself; it usually takes under a minute." };
}

export async function register(r, ctx) {
  store = ctx?.store || null;
  r.get("/api/eurycleia/:wallet", ({ params }) => eurycleia(params.wallet), { weight: 3, perMin: 10 });
}
export const _test = { compute, closeLots, priceOn };
