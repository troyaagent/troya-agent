// V11 F80 Laertes (#/laertes): orders that wait for your price, from your own wallet.
//
// Kinds: a limit buy (buy when the price falls to yours), a take profit and a stop loss (sell a share of what the wallet holds
// when the price reaches yours), a trailing stop (sell when the price falls a set % from the highest seen since the order was
// placed) and a bracket (a take profit and a stop loss on the same coin: when one fires the other is cancelled).
//
// The price is watched once a minute from the market board's price (DexScreener and Pons, at most 30 s old). When it crosses,
// the order is checked again on chain: the Gate quotes that exact trade from the owner's wallet and the price it would really
// fill at must also be past the trigger, so a stale board price never fires an order. A buy the Gate fails is blocked with the
// reason; a sell is only blocked when it cannot go through at all (no route, a failed simulation or a failed test sell).
//
// Troya never holds a key, never sends a transaction and pays no gas: a fired order becomes a swap the owner signs in their own
// wallet (Swap quotes and runs the Gate again first). A stop loss here does not sell by itself: if nobody signs, nothing is sold.
// The page and every message say so.
import { randomBytes } from "node:crypto";
import { getAddress, isAddress, Interface, formatUnits } from "ethers";
import { HttpError } from "./api.mjs";
import { requireSession } from "./auth.mjs";
import { unreachable } from "./loom.mjs";

const FILE = "laertes.json";
const NAMES = { limitBuy: "Limit buy", takeProfit: "Take profit", stopLoss: "Stop loss", trailing: "Trailing stop" };
const SELL = new Set(["takeProfit", "stopLoss", "trailing"]);
const SIGN_MS = { limitBuy: 30 * 60_000, takeProfit: 30 * 60_000, stopLoss: 15 * 60_000, trailing: 15 * 60_000 };
const DAYS = [1, 7, 30];
const PCTS = [10, 25, 50, 100];
const MAX_OPEN = 10, MAX_ALL = 1000, MAX_FIRES_PER_TICK = 5;
const ERC20 = new Interface(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)"]);
const lc = (s) => String(s || "").toLowerCase();
const clip = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, n);
const newId = () => randomBytes(6).toString("hex");
const px = (v) => (v == null || !Number.isFinite(v) ? "–" : v >= 1 ? `$${v.toFixed(4)}` : `$${v.toPrecision(4)}`);

let store = null, busy = false;
const R = () => import("./robinhood.mjs");
const M = () => import("./market.mjs");

/** The board price of a coin in USD (at most 30 s old), or null when it could not be read. */
async function boardPrice(token) {
  const r = await (await M()).getRobinhoodToken(token).catch(() => null);
  const v = Number(r?.token?.priceUsd);
  return v > 0 && Number.isFinite(v) ? { usd: v, symbol: clip(r?.token?.symbol || "COIN", 16).replace(/[^\p{L}\p{N}._-]/gu, "") || "COIN" } : null;
}
async function tokenRead(token, data) { return (await R()).rpc("robinhood", "eth_call", [{ to: token, data }, "latest"], { timeoutMs: 12_000 }); }
async function balanceOf(token, owner) { return BigInt(await tokenRead(token, ERC20.encodeFunctionData("balanceOf", [owner]))); }
async function decimalsOf(token) { return Number(BigInt(await tokenRead(token, ERC20.encodeFunctionData("decimals", [])))); }
const trigOf = (o) => (o.kind === "trailing" ? o.peakUsd * (1 - o.trailPct / 100) : o.triggerUsd);
const crossed = (o, usd) => (o.kind === "limitBuy" ? usd <= o.triggerUsd : o.kind === "takeProfit" ? usd >= o.triggerUsd : usd <= trigOf(o));
const compactGate = (g) => ({ pass: !!g.pass, checks: (g.checks || []).map((c) => ({ key: c.key, status: c.status, label: clip(c.label, 60), detail: clip(c.detail, 240) })), checkedAt: g.checkedAt || Date.now() });

async function mutate(id, fn) {
  let out = null;
  await store.update(FILE, { orders: [] }, (d) => { const o = d.orders.find((x) => x.id === id); if (o) { fn(o, d); out = o; } return d; });
  return out;
}
async function tell(owner, title, body, data) { const { addInbox } = await import("./inbox.mjs"); await addInbox(owner, { kind: "laertes", title, body, data }).catch(() => {}); }

/** The price crossed on the board: check it on chain at the order's size, then propose (or block, or wait). */
async function fire(id, boardUsd) {
  const o = (await store.readJson(FILE, { orders: [] })).orders.find((x) => x.id === id);
  if (!o || o.status !== "open") return;
  const { gateCheck } = await R();
  const name = NAMES[o.kind];
  let g, amountIn, amountTxt;
  try {
    if (SELL.has(o.kind)) {
      const bal = await balanceOf(o.token, o.owner);
      if (bal === 0n) {
        await mutate(id, (x) => { x.status = "cancelled"; x.why = `The price was reached, but the wallet holds no $${o.symbol} now.`; x.endedAt = Date.now(); });
        await tell(o.owner, `Laertes: ${name} on $${o.symbol} reached, nothing to sell`, `The price reached ${px(boardUsd)}, but your wallet holds no $${o.symbol} now, so the order ended.`, { order: id });
        return;
      }
      const raw = (bal * BigInt(o.sellPct)) / 100n;
      const dec = o.decimals ?? await decimalsOf(o.token);
      amountIn = formatUnits(raw, dec);
      amountTxt = `${o.sellPct}% of your $${o.symbol}`;
      g = await gateCheck({ tokenIn: o.token, tokenOut: "ETH", amountInRaw: raw.toString(), from: o.owner, slippageBps: o.slippageBps });
    } else {
      amountIn = o.amount;
      amountTxt = `${o.amount} ETH of $${o.symbol}`;
      g = await gateCheck({ tokenIn: "ETH", tokenOut: o.token, amountIn: o.amount, from: o.owner, slippageBps: o.slippageBps });
    }
  } catch (e) { g = { pass: false, unread: true, checks: [{ key: "read", status: "fail", label: "Gate", detail: clip(e?.message || "no answer", 160) }] }; }

  // no quote because the route was refused (no pool, not a token): a real answer, the order ends blocked with the reason
  const q = g.quote;
  const routeFail = (g.checks || []).find((c) => c.key === "route" && c.status === "fail");
  if (!q && !g.unread && routeFail && !unreachable(routeFail.detail)) {
    const why = `Route: ${routeFail.detail}`.replace(/[.\s]+$/, "");
    await mutate(id, (x) => { x.status = "blocked"; x.why = clip(why, 300); x.endedAt = Date.now(); x.fire = { at: Date.now(), boardUsd, effUsd: null, gate: compactGate(g) }; });
    await tell(o.owner, `Laertes: ${name} on $${o.symbol} blocked`, `The price reached ${px(boardUsd)} on the market board, but ${SELL.has(o.kind) ? "there is no route to sell" : "there is no route to buy"} $${o.symbol} on Robinhood Chain. ${clip(why, 300)}. Nothing was proposed and nothing was spent.`, { order: id });
    if (o.group) await cancelGroup(o, id, "The other side of the bracket ended.");
    return;
  }
  // no quote because the chain did not answer. Not a verdict: keep the order and try again next minute (said once after 5 tries)
  if (!q || g.unread) {
    const n = await mutate(id, (x) => { x.retries = (x.retries || 0) + 1; });
    if (n?.retries === 5) await tell(o.owner, `Laertes: $${o.symbol} price reached, chain not answering`, `Your ${name.toLowerCase()} on $${o.symbol} reached its price on the market board, but the trade could not be quoted on Robinhood Chain for 5 minutes. Nothing was proposed. Laertes keeps trying every minute.`, { order: id });
    return;
  }
  // the price this trade would really fill at, from the quote at the order's size
  const ethUsd = Number(await (await M()).getEthUsd().catch(() => 0)) || 0;
  const aIn = Number(q.amountIn), aOut = Number(q.amountOut);
  const effUsd = ethUsd && aIn > 0 && aOut > 0 ? (SELL.has(o.kind) ? (aOut * ethUsd) / aIn : (aIn * ethUsd) / aOut) : null;
  const trig = trigOf(o);
  const real = effUsd == null ? false : o.kind === "limitBuy" ? effUsd <= trig * 1.01 : o.kind === "takeProfit" ? effUsd >= trig * 0.99 : effUsd <= trig * 1.02;
  if (!real) { await mutate(id, (x) => { x.lastCheck = { at: Date.now(), boardUsd, effUsd }; x.retries = 0; }); return; }   // the board moved, the pool did not: not yet

  const fails = (g.checks || []).filter((c) => c.status === "fail" && c.key !== "depth");
  const blocking = SELL.has(o.kind) ? fails.filter((c) => ["route", "sim", "sell"].includes(c.key)) : (g.pass ? [] : fails);
  if (blocking.length) {
    const why = `${blocking[0].label}: ${blocking[0].detail}`.replace(/[.\s]+$/, "");
    await mutate(id, (x) => { x.status = "blocked"; x.why = clip(why, 300); x.endedAt = Date.now(); x.fire = { at: Date.now(), boardUsd, effUsd, gate: compactGate(g) }; });
    await tell(o.owner, `Laertes: ${name} on $${o.symbol} blocked`, `The price reached ${px(effUsd)}, but ${SELL.has(o.kind) ? "this sell cannot go through" : "the Gate blocked this buy"}. ${clip(why, 400)}. Nothing was proposed and nothing was spent.`, { order: id });
    if (o.group) await cancelGroup(o, id, "The other side of the bracket ended.");
    return;
  }
  const { createProposal } = await import("./inbox.mjs");
  const warn = (g.checks || []).find((c) => c.status === "warn" && c.key !== "depth");
  const mins = SIGN_MS[o.kind] / 60_000;
  const pr = await createProposal(o.owner, {
    kind: "swap", source: "laertes", ttlMs: SIGN_MS[o.kind],
    params: SELL.has(o.kind) ? { tokenIn: o.token, tokenOut: "native", amountIn, slippagePct: o.slippageBps / 100 } : { tokenIn: "native", tokenOut: o.token, amountIn, slippagePct: o.slippageBps / 100 },
    summary: `Laertes ${name.toLowerCase()}: ${SELL.has(o.kind) ? `sell ${amountTxt}` : `buy ${amountTxt}`} at about ${px(effUsd)}`,
    rationale: warn ? `The price reached your order. The Gate notes: ${warn.label}: ${warn.detail}` : "The price reached your order and the Gate passed it.",
    gate: compactGate(g),
  });
  await mutate(id, (x) => { x.status = "triggered"; x.endedAt = Date.now(); x.fire = { at: Date.now(), boardUsd, effUsd, amountIn, proposalId: pr.id, caution: warn ? clip(`${warn.label}: ${warn.detail}`, 300) : null, gate: compactGate(g) }; });
  await tell(o.owner, `Laertes: ${name} on $${o.symbol} reached ${px(effUsd)}, sign within ${mins} minutes`,
    `${SELL.has(o.kind) ? `Sell ${amountTxt}` : `Buy ${amountTxt}`} is ready on troya.codes/agent#/laertes. Sign it in your own wallet within ${mins} minutes; Swap quotes and runs the Gate again first.${SELL.has(o.kind) ? " It is not sold until you sign." : ""}`, { order: id, proposal: pr.id });
  if (o.group) await cancelGroup(o, id, "The other side of the bracket fired.");
}
async function cancelGroup(o, firedId, why) {
  await store.update(FILE, { orders: [] }, (d) => { for (const x of d.orders) if (x.group === o.group && x.id !== firedId && x.status === "open") { x.status = "cancelled"; x.why = why; x.endedAt = Date.now(); } return d; });
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const d = await store.readJson(FILE, { orders: [] });
    const open = d.orders.filter((o) => o.status === "open");
    const now = Date.now();
    for (const o of open.filter((x) => x.expiresAt <= now)) {
      await mutate(o.id, (x) => { x.status = "expired"; x.endedAt = now; });
      await tell(o.owner, `Laertes: ${NAMES[o.kind].toLowerCase()} on $${o.symbol} expired`, `Its price (${px(trigOf(o))}) was not reached before the order ran out.`, { order: o.id });
    }
    const live = open.filter((x) => x.expiresAt > now);
    const prices = new Map();
    for (const t of [...new Set(live.map((o) => o.token))]) prices.set(t, await boardPrice(t));
    // one write for the whole minute (last price, trailing peaks), then the crossed orders are checked on chain one by one
    const hit = [];
    await store.update(FILE, { orders: [] }, (dd) => {
      for (const x of dd.orders) {
        const p = x.status === "open" && x.expiresAt > now ? prices.get(x.token) : null;
        if (!p) continue;   // no price read: no verdict, the next minute asks again
        x.lastUsd = p.usd; x.lastAt = now;
        if (x.kind === "trailing" && p.usd > x.peakUsd) x.peakUsd = p.usd;
        if (crossed(x, p.usd)) hit.push([x.id, p.usd]);
      }
      return dd;
    });
    for (const [oid, usd] of hit.slice(0, MAX_FIRES_PER_TICK)) await fire(oid, usd).catch((e) => console.warn("[laertes] fire", oid, e.message));
  } finally { busy = false; }
}

function publicOrder(o, states) {
  return {
    id: o.id, kind: o.kind, name: NAMES[o.kind], side: SELL.has(o.kind) ? "sell" : "buy", token: getAddress(o.token), symbol: o.symbol, group: o.group || null,
    amount: o.amount || null, sellPct: o.sellPct || null, triggerUsd: o.kind === "trailing" ? null : o.triggerUsd, trailPct: o.trailPct || null,
    peakUsd: o.peakUsd || null, stopUsd: o.kind === "trailing" ? trigOf(o) : null, refUsd: o.refUsd, lastUsd: o.lastUsd ?? null, lastAt: o.lastAt ?? null,
    slippagePct: o.slippageBps / 100, status: o.status, why: o.why || null, createdAt: o.createdAt, expiresAt: o.expiresAt, endedAt: o.endedAt || null,
    fire: o.fire ? { at: o.fire.at, effUsd: o.fire.effUsd, amountIn: o.fire.amountIn || null, caution: o.fire.caution || null, proposalId: o.fire.proposalId || null, proposal: o.fire.proposalId ? states.get(o.fire.proposalId) || { status: "expired" } : null } : null,
  };
}
async function proposalStates(owner) {
  const { listProposals } = await import("./inbox.mjs");
  const out = new Map();
  for (const x of await listProposals(owner).catch(() => [])) if (x.source === "laertes") out.set(x.id, { status: x.status, hash: x.result?.hash || null, expiresAt: x.expiresAt });
  return out;
}

async function createOrders(owner, b) {
  const token = String(b.token || "").trim();
  if (!isAddress(token)) throw new HttpError(400, "Paste the coin's contract address (0x + 40 hex characters).");
  const kind = String(b.kind || "");
  if (![...Object.keys(NAMES), "bracket"].includes(kind)) throw new HttpError(400, "Pick an order: limit buy, take profit, stop loss, trailing stop or a bracket.");
  const Rm = await R();
  if ([lc(Rm.ADDR.weth), lc(Rm.ADDR.usdg)].includes(lc(token))) throw new HttpError(400, "Pick a coin other than WETH or USDG.");
  const days = Number(b.days) || 7;
  if (!DAYS.includes(days)) throw new HttpError(400, "Pick how long the order waits: 1, 7 or 30 days.");
  const now = await boardPrice(lc(token));
  if (!now) throw new HttpError(503, "This coin's price could not be read right now (the market board did not answer). Nothing was placed, so this is not a clean result. Try again in a minute.");
  const num = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : null; };
  const sellish = SELL.has(kind) || kind === "bracket";
  let sellPct = null, amount = null, decimals = null;
  if (sellish) {
    sellPct = Number(b.sellPct);
    if (!PCTS.includes(sellPct)) throw new HttpError(400, "Pick how much to sell: 10, 25, 50 or 100% of what the wallet holds then.");
    const bal = await balanceOf(lc(token), owner).catch(() => { throw new HttpError(503, "Your balance of this coin could not be read right now (Robinhood Chain did not answer). Nothing was placed, so this is not a clean result. Try again in a minute."); });
    if (bal === 0n) throw new HttpError(400, `Your wallet holds no $${now.symbol}, so there is nothing to sell. A limit buy can wait for a price instead.`);
    decimals = await decimalsOf(lc(token)).catch(() => 18);
  } else {
    amount = String(b.amount ?? "").trim();
    if (!/^\d+(\.\d{1,18})?$/.test(amount) || !(Number(amount) >= 0.0001 && Number(amount) <= 1)) throw new HttpError(400, "Each limit buy must be between 0.0001 and 1 ETH.");
  }
  const slipDefault = kind === "stopLoss" || kind === "trailing" || kind === "bracket" ? 3 : 1;
  const slippageBps = Math.round(Math.min(10, Math.max(0.3, Number(b.slippage) || slipDefault)) * 100);
  const base = { owner: lc(owner), token: lc(token), symbol: now.symbol, refUsd: now.usd, lastUsd: now.usd, lastAt: Date.now(), createdAt: Date.now(), expiresAt: Date.now() + days * 86_400_000, status: "open", slippageBps, sellPct, amount, decimals };
  const orders = [];
  const at = (v, what) => { const x = num(v); if (!x) throw new HttpError(400, `Write the ${what} price in USD.`); return x; };
  if (kind === "limitBuy") { const t = at(b.price, "buy"); if (t >= now.usd) throw new HttpError(400, `$${now.symbol} is already at ${px(now.usd)}, at or below your price. Buy it now in Swap instead.`); orders.push({ kind, triggerUsd: t }); }
  if (kind === "takeProfit") { const t = at(b.price, "take-profit"); if (t <= now.usd) throw new HttpError(400, `$${now.symbol} is already at ${px(now.usd)}, at or above your price. Sell it now in Swap instead.`); orders.push({ kind, triggerUsd: t }); }
  if (kind === "stopLoss") { const t = at(b.price, "stop-loss"); if (t >= now.usd) throw new HttpError(400, `$${now.symbol} is already at ${px(now.usd)}, at or below your stop. Sell it now in Swap instead.`); orders.push({ kind, triggerUsd: t }); }
  if (kind === "trailing") { const p = Number(b.trailPct); if (!(p >= 3 && p <= 50)) throw new HttpError(400, "Pick a trailing distance between 3% and 50%."); orders.push({ kind, trailPct: p, peakUsd: now.usd }); }
  if (kind === "bracket") {
    const tp = at(b.price, "take-profit"), sl = at(b.stopPrice, "stop-loss");
    if (!(tp > now.usd && sl < now.usd)) throw new HttpError(400, `$${now.symbol} is at ${px(now.usd)}: the take profit must be above it and the stop loss below it.`);
    const group = newId();
    orders.push({ kind: "takeProfit", triggerUsd: tp, group }, { kind: "stopLoss", triggerUsd: sl, group });
  }
  const d0 = await store.readJson(FILE, { orders: [] });
  if (d0.orders.filter((o) => lc(o.owner) === lc(owner) && o.status === "open").length + orders.length > MAX_OPEN) throw new HttpError(400, `You can have ${MAX_OPEN} open orders. Cancel one first.`);
  if (d0.orders.filter((o) => o.status === "open").length >= MAX_ALL) throw new HttpError(503, "Laertes is full right now. Try again tomorrow.");
  const made = orders.map((o) => ({ id: newId(), ...base, ...o }));
  await store.update(FILE, { orders: [] }, (d) => {
    d.orders.push(...made);
    // keep the file small: ended orders older than 30 days go
    d.orders = d.orders.filter((o) => o.status === "open" || (o.endedAt || o.createdAt) > Date.now() - 30 * 86_400_000);
    return d;
  });
  return { orders: made.map((o) => publicOrder(o, new Map())), priceUsd: now.usd };
}

export async function register(r, ctx) {
  store = ctx.store;
  setInterval(() => tick().catch((e) => console.warn("[laertes] tick", e.message)), 60_000).unref();

  r.get("/api/laertes", async ({ req }) => {
    const s = requireSession(req);
    const d = await store.readJson(FILE, { orders: [] });
    const mine = d.orders.filter((o) => lc(o.owner) === lc(s.address)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
    const states = await proposalStates(s.address);
    return { orders: mine.map((o) => publicOrder(o, states)), maxOpen: MAX_OPEN, days: DAYS, pcts: PCTS, signWindowMin: Object.fromEntries(Object.entries(SIGN_MS).map(([k, v]) => [k, v / 60_000])) };
  });
  r.get("/api/laertes/stats", async () => {
    const d = await store.readJson(FILE, { orders: [] });
    const n = (st) => d.orders.filter((o) => o.status === st).length;
    return { orders: d.orders.length, open: n("open"), triggered: n("triggered"), blocked: n("blocked"), expired: n("expired"), cancelled: n("cancelled") };
  });
  r.post("/api/laertes", async ({ req, body }) => createOrders(requireSession(req).address, body || {}), { weight: 3, perMin: 10, maxBody: 2048 });
  r.post("/api/laertes/:id", async ({ req, params, body }) => {
    const s = requireSession(req);
    if (String(body?.action || "") !== "cancel") throw new HttpError(400, "Send action: cancel.");
    const d = await store.readJson(FILE, { orders: [] });
    const o = d.orders.find((x) => x.id === params.id && lc(x.owner) === lc(s.address));
    if (!o) throw new HttpError(404, "No such order on this wallet.");
    if (o.status !== "open") throw new HttpError(400, "This order has already ended.");
    const out = await mutate(o.id, (x) => { x.status = "cancelled"; x.why = "Cancelled by you."; x.endedAt = Date.now(); });
    return { order: publicOrder(out, new Map()) };
  }, { weight: 1, perMin: 30, maxBody: 256 });
}

/** Tests only. */
export const _test = { createOrders, tick, fire, publicOrder, useStore: (s) => { store = s; } };
