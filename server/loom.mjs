// V11 F79 Loom (#/loom): scheduled buys from your own wallet, with the Gate run again before every one.
//
// At each turn of a plan the Gate checks that exact buy (the plan's coin, size and paying token, simulated from the owner's
// wallet). A failed check, or a check that could not read, skips the turn: nothing is proposed and the owner is told why in
// the inbox and Telegram. A passed check (clear or with cautions) becomes a swap proposal: "Sign in my wallet" opens Swap,
// which quotes again and runs the Gate again before the wallet is asked to sign.
//
// Troya never holds a key for Loom, never sends a transaction and pays no gas for it: every buy is signed by the owner.
// Three buys left unsigned in a row pause the plan, so a forgotten plan does not keep writing to someone.
import { randomBytes } from "node:crypto";
import { getAddress, isAddress } from "ethers";
import { HttpError } from "./api.mjs";
import { requireSession } from "./auth.mjs";

const FILE = "loom.json";
const EVERY_H = [1, 4, 12, 24, 72, 168];
const MAX_ACTIVE = 5, MAX_TURNS = 60, MAX_PLANS_ALL = 2000;
const SIGN_MS = 60 * 60_000;        // a Loom buy can be signed for an hour (a chat proposal: 10 minutes)
const UNSIGNED_PAUSE = 3;
const LIMITS = { eth: { min: 0.0001, max: 1, symbol: "ETH" }, usdg: { min: 0.5, max: 2000, symbol: "USDG" } };
const lc = (s) => String(s || "").toLowerCase();
const clip = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, n);
const newId = () => randomBytes(6).toString("hex");
// the words a failed read leaves in a route line: the chain did not answer, which says nothing about the coin
export const unreachable = (d) => /could not reach|could not be read|timed? ?out|fetch failed|\b429\b|\bbusy\b|ECONN|socket|no upstream|did not answer/i.test(String(d || ""));
const fmtH = (h) => (h % 24 === 0 ? (h === 24 ? "every day" : h === 168 ? "every week" : `every ${h / 24} days`) : h === 1 ? "every hour" : `every ${h} hours`);
const when = (ms) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

let store = null, busy = false;
const R = () => import("./robinhood.mjs");

async function usdgAddress() { return lc((await R()).ADDR.usdg); }
const payToken = async (p) => (p.pay === "usdg" ? await usdgAddress() : "native");

/** The Gate on one turn's buy. Never throws: a check that could not run is a failed turn with the reason. */
async function gateTurn(p) {
  const { gateCheck } = await R();
  const tokenIn = p.pay === "usdg" ? await usdgAddress() : "ETH";
  try {
    const g = await gateCheck({ tokenIn, tokenOut: p.token, amountIn: p.amount, from: p.owner, slippageBps: p.slippageBps });
    return g;
  } catch (e) {
    return { pass: false, checks: [{ key: "read", status: "fail", label: "Gate", detail: `The Gate could not run (${clip(e?.message || "no answer", 140)}). Nothing is bought on a check that did not happen.` }] };
  }
}
const compactGate = (g) => ({ pass: !!g.pass, checks: (g.checks || []).map((c) => ({ key: c.key, status: c.status, label: clip(c.label, 60), detail: clip(c.detail, 240) })), checkedAt: g.checkedAt || Date.now() });
const firstOf = (g, st) => (g.checks || []).find((c) => c.status === st && c.key !== "depth") || (g.checks || []).find((c) => c.status === st);

async function proposalStates(owner) {
  const { listProposals } = await import("./inbox.mjs");
  const out = new Map();
  for (const x of await listProposals(owner).catch(() => [])) if (x.source === "loom") out.set(x.id, { status: x.status, hash: x.result?.hash || null });
  return out;
}

/** One due turn of one plan. */
async function runTurn(id) {
  const snap = (await store.readJson(FILE, { plans: [] })).plans.find((x) => x.id === id);
  if (!snap || snap.status !== "active" || snap.nextAt > Date.now()) return;
  const { createProposal, addInbox } = await import("./inbox.mjs");

  // three buys in a row left unsigned (expired or dismissed): pause instead of writing again
  const states = await proposalStates(snap.owner);
  const log = snap.log || [];
  const since = log.map((l) => l.kind).lastIndexOf("resumed") + 1;   // a resume starts the count again
  const lastProposed = log.slice(since).filter((l) => l.kind === "proposed").slice(-UNSIGNED_PAUSE);
  const unsigned = lastProposed.length === UNSIGNED_PAUSE && lastProposed.every((l) => ["expired", "rejected"].includes(states.get(l.proposalId)?.status));
  if (unsigned) {
    await mutate(id, (p) => { p.status = "paused"; p.pausedWhy = `The last ${UNSIGNED_PAUSE} buys were not signed.`; });
    await addInbox(snap.owner, { kind: "loom", title: `Loom paused: $${snap.symbol}`, body: `The last ${UNSIGNED_PAUSE} scheduled buys of $${snap.symbol} were not signed, so the plan is paused. Resume it on troya.codes/agent#/loom when you want it again.`, data: { plan: id } }).catch(() => {});
    return;
  }

  const turn = (snap.done || 0) + (snap.skipped || 0) + 1;
  const g = await gateTurn(snap);
  const cur = (await store.readJson(FILE, { plans: [] })).plans.find((x) => x.id === id);
  if (!cur || cur.status !== "active") return;   // stopped or paused while the Gate ran
  const of = `turn ${turn} of ${snap.turns}`;
  const amountTxt = `${snap.amount} ${LIMITS[snap.pay].symbol}`;
  let entry;
  if (!g.pass) {
    const why = firstOf(g, "fail");
    const reason = (why ? `${why.label}: ${why.detail}` : "the Gate did not pass this buy").replace(/[.\s]+$/, "");
    entry = { at: Date.now(), turn, kind: "skipped", why: clip(reason, 300), gate: compactGate(g) };
    await addInbox(snap.owner, { kind: "loom", title: `Loom skipped a buy of $${snap.symbol} (${of})`, body: `The Gate said no to ${amountTxt} of $${snap.symbol}. ${clip(reason, 400)}. Nothing was proposed and nothing was spent.`, data: { plan: id } }).catch(() => {});
  } else {
    const warn = firstOf(g, "warn");
    const pr = await createProposal(snap.owner, {
      kind: "swap", source: "loom", ttlMs: SIGN_MS,
      params: { tokenIn: await payToken(snap), tokenOut: snap.token, amountIn: snap.amount, slippagePct: snap.slippageBps / 100 },
      summary: `Loom: buy $${snap.symbol} with ${amountTxt} (${of})`,
      rationale: warn ? `The Gate passed with a caution. ${warn.label}: ${warn.detail}` : "The Gate passed: every check is clear.",
      gate: compactGate(g),
    });
    entry = { at: Date.now(), turn, kind: "proposed", proposalId: pr.id, caution: warn ? clip(`${warn.label}: ${warn.detail}`, 300) : null, gate: compactGate(g) };
    await addInbox(snap.owner, { kind: "loom", title: `Loom: buy $${snap.symbol} ready to sign (${of})`, body: `The Gate passed ${amountTxt} of $${snap.symbol}${warn ? ` with a caution (${clip(warn.label, 60)})` : ""}. Sign it in your own wallet within 60 minutes on troya.codes/agent#/loom. Swap quotes and runs the Gate again first.`, data: { plan: id, proposal: pr.id } }).catch(() => {});
  }
  await mutate(id, (p) => {
    p.log = [...(p.log || []), entry].slice(-MAX_TURNS);
    if (entry.kind === "skipped") p.skipped = (p.skipped || 0) + 1; else p.done = (p.done || 0) + 1;
    const step = p.everyH * 3600_000;
    p.nextAt += step;
    while (p.nextAt <= Date.now()) p.nextAt += step;   // a server restart never fires a backlog of turns
    p.lastAt = entry.at;
    if (p.done + p.skipped >= p.turns) { p.status = "finished"; p.finishedAt = Date.now(); }
  });
}

async function mutate(id, fn) {
  let out = null;
  await store.update(FILE, { plans: [] }, (d) => { const p = d.plans.find((x) => x.id === id); if (p) { fn(p); out = p; } return d; });
  return out;
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const due = (await store.readJson(FILE, { plans: [] })).plans.filter((p) => p.status === "active" && p.nextAt <= Date.now()).sort((a, b) => a.nextAt - b.nextAt).slice(0, 6);
    for (const p of due) await runTurn(p.id).catch((e) => console.warn("[loom] turn", p.id, e.message));
  } finally { busy = false; }
}

function publicPlan(p, states) {
  return {
    id: p.id, token: getAddress(p.token), symbol: p.symbol, pay: p.pay, payToken: p.payAddr ? getAddress(p.payAddr) : "native", paySymbol: LIMITS[p.pay].symbol, amount: p.amount, everyH: p.everyH, every: fmtH(p.everyH),
    turns: p.turns, done: p.done || 0, skipped: p.skipped || 0, status: p.status, pausedWhy: p.pausedWhy || null, slippagePct: p.slippageBps / 100,
    createdAt: p.createdAt, nextAt: p.status === "active" ? p.nextAt : null, lastAt: p.lastAt || null,
    log: (p.log || []).slice().reverse().map((l) => ({ ...l, proposal: l.proposalId ? states.get(l.proposalId) || { status: "expired" } : null })),
  };
}

async function createPlan(owner, b) {
  const token = String(b.token || "").trim();
  if (!isAddress(token)) throw new HttpError(400, "Paste the coin's contract address (0x + 40 hex characters).");
  const pay = String(b.pay || "eth").toLowerCase() === "usdg" ? "usdg" : "eth";
  const L = LIMITS[pay];
  const amt = String(b.amount ?? "").trim();
  if (!/^\d+(\.\d{1,18})?$/.test(amt) || !(Number(amt) >= L.min && Number(amt) <= L.max)) throw new HttpError(400, `Each buy must be between ${L.min} and ${L.max} ${L.symbol}.`);
  const everyH = Number(b.everyH);
  if (!EVERY_H.includes(everyH)) throw new HttpError(400, "Pick how often: every 1, 4 or 12 hours, every day, every 3 days or every week.");
  const turns = Math.round(Number(b.turns));
  if (!(turns >= 2 && turns <= MAX_TURNS)) throw new HttpError(400, `Pick between 2 and ${MAX_TURNS} buys.`);
  const slippageBps = Math.round(Math.min(5, Math.max(0.3, Number(b.slippage) || 1)) * 100);
  const R_ = await R();
  if ([lc(R_.ADDR.weth), lc(R_.ADDR.usdg)].includes(lc(token))) throw new HttpError(400, "Loom buys a coin with ETH or USDG; pick a coin other than WETH or USDG.");

  const d0 = await store.readJson(FILE, { plans: [] });
  if (d0.plans.filter((p) => lc(p.owner) === lc(owner) && ["active", "paused"].includes(p.status)).length >= MAX_ACTIVE) throw new HttpError(400, `You already have ${MAX_ACTIVE} running or paused plans. Stop one first.`);
  if (d0.plans.length >= MAX_PLANS_ALL) throw new HttpError(503, "Loom is full right now. Try again tomorrow.");

  // the first Gate read names the coin and proves a route exists; its verdict is shown, the first turn runs it again
  const probe = { owner: lc(owner), token: lc(token), pay, amount: amt, slippageBps };
  const g = await gateTurn(probe);
  const route = (g.checks || []).find((c) => c.key === "route");
  // a chain that did not answer is not "no route" (Polites, 22 Dec 2026): only a real refusal is a 400
  if (!g.quote && route?.status === "fail" && !unreachable(route.detail)) throw new HttpError(400, `No route to buy this coin with ${L.symbol}: ${clip(route.detail, 200)}`);
  if (!g.quote) throw new HttpError(503, "This coin could not be read right now (Robinhood Chain did not answer). Nothing was set up, so this is not a clean result. Try again in a minute.");
  const symbol = clip(g.quote?.tokenOut?.symbol || "COIN", 16).replace(/[^\p{L}\p{N}._-]/gu, "") || "COIN";

  const plan = { id: newId(), owner: lc(owner), token: lc(token), symbol, pay, payAddr: pay === "usdg" ? lc(R_.ADDR.usdg) : null, amount: amt, everyH, turns, slippageBps, status: "active", createdAt: Date.now(), nextAt: Date.now() + 30_000, done: 0, skipped: 0, log: [] };
  await store.update(FILE, { plans: [] }, (d) => { d.plans.push(plan); return d; });
  setTimeout(() => tick().catch(() => {}), 32_000).unref?.();
  return { plan: publicPlan(plan, new Map()), firstGate: compactGate(g) };
}

export async function register(r, ctx) {
  store = ctx.store;
  setInterval(() => tick().catch((e) => console.warn("[loom] tick", e.message)), 60_000).unref();

  r.get("/api/loom", async ({ req }) => {
    const s = requireSession(req);
    const d = await store.readJson(FILE, { plans: [] });
    const mine = d.plans.filter((p) => lc(p.owner) === lc(s.address)).sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
    const states = await proposalStates(s.address);
    return { plans: mine.map((p) => publicPlan(p, states)), limits: LIMITS, every: EVERY_H.map((h) => ({ h, label: fmtH(h) })), maxTurns: MAX_TURNS, signWindowMin: SIGN_MS / 60_000 };
  });
  r.get("/api/loom/stats", async () => {
    const d = await store.readJson(FILE, { plans: [] });
    const n = (f) => d.plans.filter(f).length;
    const turns = d.plans.flatMap((p) => p.log || []);
    return { plans: d.plans.length, active: n((p) => p.status === "active"), proposed: turns.filter((l) => l.kind === "proposed").length, skipped: turns.filter((l) => l.kind === "skipped").length };
  });
  r.post("/api/loom", async ({ req, body }) => createPlan(requireSession(req).address, body || {}), { weight: 3, perMin: 6, maxBody: 2048 });
  r.post("/api/loom/:id", async ({ req, params, body }) => {
    const s = requireSession(req);
    const action = String(body?.action || "");
    if (!["pause", "resume", "stop"].includes(action)) throw new HttpError(400, "Send action: pause, resume or stop.");
    const d = await store.readJson(FILE, { plans: [] });
    const p = d.plans.find((x) => x.id === params.id && lc(x.owner) === lc(s.address));
    if (!p) throw new HttpError(404, "No such plan on this wallet.");
    if (p.status === "finished" || p.status === "stopped") throw new HttpError(400, "This plan has ended. Make a new one.");
    const out = await mutate(p.id, (x) => {
      if (action === "pause") { x.status = "paused"; x.pausedWhy = "Paused by you."; }
      if (action === "stop") { x.status = "stopped"; x.stoppedAt = Date.now(); }
      if (action === "resume") {
        x.status = "active"; x.pausedWhy = null;
        if (x.nextAt <= Date.now()) x.nextAt = Date.now() + 30_000;
        x.log = [...(x.log || []), { at: Date.now(), turn: null, kind: "resumed" }].slice(-MAX_TURNS);   // the unsigned count starts again
      }
    });
    return { plan: publicPlan(out, await proposalStates(s.address)) };
  }, { weight: 1, perMin: 20, maxBody: 256 });
}

/** Tests only. */
export const _test = { createPlan, tick, publicPlan, useStore: (s) => { store = s; } };
