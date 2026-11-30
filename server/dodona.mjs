// F101 Dodona (V11 Penelope, 30 Nov 2026), first round: forecasts for reputation. Dodona was the oldest oracle of the
// Greeks, where answers came from the rustling of a sacred oak. Here every day asks a few plain questions, "will ETH be above
// $X at 00:00 UTC tomorrow?", and anyone answers with a probability, signed for free with their wallet. Chainlink's feed on
// Robinhood Chain settles each question, and every forecast is graded with a Brier score: (probability − outcome)², where
// 0 is perfect, 0.25 is a coin flip and 1 is certain and wrong. No money, no stakes and no prizes (owner's rules): only a
// public record of who sees the market most clearly. The version with USDG and $TROYA comes later, if at all.
//   · questions: ETH, BTC and two stock tokens with Chainlink 24/7 feeds; the line is the price when the day opens, rounded
//   · a forecast is an EIP-712 signature (domain "Troya Dodona" v1, chain 4663): { question, probability (1–99), issuedAt };
//     contract wallets too. One per wallet per question; a later one replaces it until the question locks, 12 hours before
//     it settles, so everyone forecasts the same horizon. The crowd's average is shown only after the lock
//   · the price at the settle time is the last Chainlink round at or before it (its round id and time are kept); above
//     means strictly above the line
//   · a day's results are sealed (server/seal.mjs)
//   GET  /api/dodona[?address=]   open and locked questions, the last settled ones, the leaderboard, your record
//   POST /api/dodona/forecast     { question, probability, issuedAt, signature, address }
import { Interface, getAddress, isAddress, verifyTypedData, TypedDataEncoder } from "ethers";
import { HttpError } from "./api.mjs";

const FILE = "dodona.json";   // { questions: { id: q }, scores: { addr: { n, sum } } }
const DOMAIN = { name: "Troya Dodona", version: "1", chainId: 4663 };
const TYPES = { Forecast: [{ name: "question", type: "string" }, { name: "probability", type: "uint8" }, { name: "issuedAt", type: "uint64" }] };
export const dodonaTypedData = { domain: DOMAIN, types: TYPES, primaryType: "Forecast" };
const DAY = 86_400_000, HOUR = 3_600_000, MIN_RANKED = 5;
const FEEDS_URL = "https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json";
const ASSETS = [
  { key: "ETH", label: "ETH", name: "ETH / USD" }, { key: "BTC", label: "BTC", name: "BTC / USD" },
  { key: "NVDA", label: "NVDA (stock token)", name: "Robinhood NVDA (24/7)" }, { key: "TSLA", label: "TSLA (stock token)", name: "Robinhood TSLA (24/7)" },
];
const feedI = new Interface([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
]);
const lc = (s) => String(s || "").toLowerCase();
let store = null, busy = false, feedsMemo = null;

async function feeds() {
  if (feedsMemo && Date.now() - feedsMemo.at < DAY) return feedsMemo.v;
  let list = await fetch(FEEDS_URL, { signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!Array.isArray(list) || !list.length) list = (await store.readJson("icarius-feeds.json", []).catch(() => [])) || [];
  const v = {};
  for (const a of ASSETS) { const f = list.find((x) => x.name === a.name && isAddress(x.proxyAddress || "")); if (f) v[a.key] = { address: getAddress(f.proxyAddress), decimals: Number(f.decimals ?? 8), feed: f.name }; }
  feedsMemo = { at: Date.now(), v };
  return v;
}
async function rpcCall(to, data) { const r = await import("./robinhood.mjs"); return r.rpc("robinhood", "eth_call", [{ to, data }, "latest"], { timeoutMs: 12_000 }); }
const round = (raw) => feedI.decodeFunctionResult("latestRoundData", raw);
/** The price in force at time T: the last Chainlink round updated at or before T (walks back from the latest). */
export async function priceAt(feed, tMs, read = rpcCall) {
  let r = round(await read(feed.address, feedI.encodeFunctionData("latestRoundData")));
  for (let i = 0; i < 30 && Number(r.updatedAt) * 1000 > tMs; i++) {
    const prev = BigInt(r.roundId) - 1n;
    if (prev <= 0n) break;
    // a round that does not exist reverts on Chainlink: then there is no price at that time, never a guess
    try { r = feedI.decodeFunctionResult("getRoundData", await read(feed.address, feedI.encodeFunctionData("getRoundData", [prev]))); } catch { return null; }
  }
  if (Number(r.updatedAt) * 1000 > tMs) return null;
  return { price: Number(r.answer) / 10 ** feed.decimals, roundId: r.roundId.toString(), updatedAt: Number(r.updatedAt) * 1000 };
}
/** A round line near the price: two to three significant steps, so the question opens close to even. */
export function lineFor(p) {
  const step = 10 ** Math.floor(Math.log10(p)) / (p >= 2 * 10 ** Math.floor(Math.log10(p)) ? 20 : 50);
  return Math.round(p / step) * step;
}
export const brier = (p, outcome) => (p / 100 - outcome) ** 2;
const fmt = (x) => (x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x.toLocaleString("en-US", { maximumFractionDigits: 2 }));

async function openDay(resolveAt) {
  const fd = await feeds();
  const day = new Date(resolveAt).toISOString().slice(0, 10);
  const lockAt = Math.max(resolveAt - 12 * HOUR, Math.min(resolveAt - 2 * HOUR, Date.now() + HOUR));
  const made = [];
  for (const a of ASSETS) {
    const f = fd[a.key];
    if (!f) continue;
    const now = await priceAt(f, Date.now()).catch(() => null);
    if (!now) continue;
    const line = lineFor(now.price);
    made.push({ id: `${day}:${a.key}`, asset: a.key, label: a.label, feed: f, line, openPrice: now.price, question: `Will ${a.label} be above $${fmt(line)} at 00:00 UTC on ${day}?`, openedAt: Date.now(), lockAt, resolveAt, forecasts: {} });
  }
  if (made.length) await store.update(FILE, { questions: {}, scores: {} }, (d) => { d.questions ||= {}; for (const q of made) if (!d.questions[q.id]) d.questions[q.id] = q; return d; });
  return made.length;
}
async function settle(q) {
  const p = await priceAt(q.feed, q.resolveAt);
  if (!p) return null;
  const outcome = p.price > q.line ? 1 : 0;
  const fs = Object.entries(q.forecasts || {});
  const crowd = fs.length ? fs.reduce((a, [, f]) => a + f.p, 0) / fs.length : null;
  return { outcome, price: p.price, roundId: p.roundId, priceAt: p.updatedAt, crowd, crowdBrier: crowd != null ? brier(crowd, outcome) : null, settledAt: Date.now() };
}
async function tick() {
  if (busy || !store) return;
  busy = true;
  try {
    const now = Date.now();
    const next = Math.ceil(now / DAY) * DAY;   // the next 00:00 UTC
    const d = await store.readJson(FILE, { questions: {}, scores: {} });
    if (!Object.values(d.questions || {}).some((q) => q.resolveAt === next)) await openDay(next);
    const due = Object.values(d.questions || {}).filter((q) => !q.result && q.resolveAt <= now - 2 * 60_000);
    const settledDays = new Set();
    for (const q of due) {
      const res = await settle(q).catch(() => null);
      if (!res) continue;
      await store.update(FILE, { questions: {}, scores: {} }, (x) => {
        const k = x.questions[q.id];
        if (!k || k.result) return x;
        k.result = res;
        x.scores ||= {};
        for (const [addr, f] of Object.entries(k.forecasts || {})) { const s = (x.scores[addr] ||= { n: 0, sum: 0 }); s.n += 1; s.sum += brier(f.p, res.outcome); }
        return x;
      });
      settledDays.add(q.id.split(":")[0]);
    }
    for (const day of settledDays) {
      const x = await store.readJson(FILE, { questions: {} });
      const qs = Object.values(x.questions).filter((q) => q.id.startsWith(day + ":") && q.result);
      import("./seal.mjs").then((m) => m.seal("dodona", day, { questions: qs.map((q) => ({ id: q.id, line: q.line, price: q.result.price, roundId: q.result.roundId, outcome: q.result.outcome, forecasts: Object.keys(q.forecasts || {}).length, crowd: q.result.crowd })) }, `Dodona ${day}: ${qs.length} questions settled`)).catch(() => {});
    }
    // keep 60 days
    const cut = now - 60 * DAY;
    if (Object.values(d.questions || {}).some((q) => q.resolveAt < cut)) await store.update(FILE, { questions: {}, scores: {} }, (x) => { for (const [k, q] of Object.entries(x.questions)) if (q.resolveAt < cut) delete x.questions[k]; return x; });
  } catch (e) { console.warn("[dodona]", e.message); }
  finally { busy = false; }
}

export async function forecast(body) {
  const A = isAddress(String(body?.address || "")) ? getAddress(lc(body.address)) : null;
  if (!A) throw new HttpError(400, "Connect a wallet first.");
  const qid = String(body?.question || "").slice(0, 40), p = Math.round(Number(body?.probability)), issuedAt = Math.floor(Number(body?.issuedAt) || 0);
  if (!(p >= 1 && p <= 99)) throw new HttpError(400, "Pick a probability from 1% to 99%.");
  if (Math.abs(Date.now() - issuedAt * 1000) > 10 * 60_000) throw new HttpError(400, "That signature is too old or from the future; sign again.");
  const d = await store.readJson(FILE, { questions: {}, scores: {} });
  const q = d.questions?.[qid];
  if (!q) throw new HttpError(404, "No such question.");
  if (Date.now() >= q.lockAt) throw new HttpError(409, `This question locked at ${new Date(q.lockAt).toISOString().slice(11, 16)} UTC; it settles at 00:00 UTC.`);
  const m = { question: qid, probability: p, issuedAt };
  const signature = String(body?.signature || "");
  let ok = false;
  try { ok = lc(verifyTypedData(DOMAIN, TYPES, m, signature)) === lc(A); } catch { ok = false; }
  if (!ok) {
    const { contractWalletSignedHash } = await import("./sigcheck.mjs");
    ok = await contractWalletSignedHash(A, TypedDataEncoder.hash(DOMAIN, TYPES, m), signature, 4663).catch(() => false);
  }
  if (!ok) throw new HttpError(400, "That signature is not from this wallet.");
  await store.update(FILE, { questions: {}, scores: {} }, (x) => { const k = x.questions[qid]; if (k && Date.now() < k.lockAt) k.forecasts[lc(A)] = { p, at: Date.now(), issuedAt, signature }; return x; });
  return { question: qid, probability: p, note: `Saved: ${p}% that it ends above the line. You can change it until ${new Date(q.lockAt).toISOString().slice(11, 16)} UTC.` };
}

export function board(scores = {}) {
  return Object.entries(scores).filter(([, s]) => s.n >= MIN_RANKED).map(([a, s]) => ({ address: getAddress(a), forecasts: s.n, brier: Math.round((s.sum / s.n) * 10000) / 10000, skill: Math.round((1 - s.sum / s.n / 0.25) * 1000) / 10 }))
    .sort((p, q) => p.brier - q.brier || q.forecasts - p.forecasts).slice(0, 25);
}
export async function view(address) {
  const d = await store.readJson(FILE, { questions: {}, scores: {} });
  const me = isAddress(String(address || "")) ? lc(address) : null;
  const now = Date.now();
  const pub = (q) => {
    const fs = Object.values(q.forecasts || {});
    const locked = now >= q.lockAt;
    return { id: q.id, question: q.question, asset: q.asset, line: q.line, openPrice: q.openPrice, feed: q.feed?.feed, feedAddress: q.feed?.address, lockAt: q.lockAt, resolveAt: q.resolveAt,
      forecasts: fs.length, crowd: locked && fs.length ? Math.round(fs.reduce((a, f) => a + f.p, 0) / fs.length) : null, mine: me && q.forecasts?.[me] ? q.forecasts[me].p : null, result: q.result || null,
      myBrier: me && q.result && q.forecasts?.[me] ? Math.round(brier(q.forecasts[me].p, q.result.outcome) * 10000) / 10000 : null };
  };
  const all = Object.values(d.questions || {}).sort((a, b) => b.resolveAt - a.resolveAt || a.id.localeCompare(b.id));
  const s = me ? d.scores?.[me] : null;
  return {
    open: all.filter((q) => !q.result && now < q.lockAt).map(pub), locked: all.filter((q) => !q.result && now >= q.lockAt).map(pub), settled: all.filter((q) => q.result).slice(0, 24).map(pub),
    leaderboard: board(d.scores), minRanked: MIN_RANKED, you: s ? { forecasts: s.n, brier: Math.round((s.sum / s.n) * 10000) / 10000 } : null,
    typedData: dodonaTypedData,
    note: "Reputation only: no money, no stakes, no prizes. Brier score: (probability − outcome)², lower is better; 0.25 is what always saying 50% earns. Settled by Chainlink's feed on Robinhood Chain: the last round at or before 00:00 UTC.",
  };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/dodona", ({ query }) => view(query.address), { weight: 1, perMin: 60 });
  r.post("/api/dodona/forecast", ({ body }) => forecast(body), { weight: 1, perMin: 30 });
  setTimeout(() => tick().catch(() => {}), 90_000).unref?.();
  setInterval(() => tick().catch(() => {}), 5 * 60_000).unref?.();
}

export const _test = { priceAt, lineFor, brier, board, setStore: (s) => { store = s; } };
