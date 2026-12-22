// F94 Agora (V11 Penelope, 30 Nov 2026): holders choose what ships next. In the Odyssey, Telemachus calls the men of Ithaca
// to the agora, the open assembly, for the first time in twenty years, and everyone may speak. Here a round asks one
// question (which planned phase ships next), and every $TROYA holder can answer by signing, for free, with their wallet.
//   · a vote is an EIP-712 signature (domain "Troya Agora" v1, chain 4663): { round, choice, issuedAt }; contract wallets
//     too (ERC-1271 / ERC-6492, server/sigcheck.mjs). Nothing is sent and nothing costs gas
//   · weight = the $TROYA the wallet holds (the wallet, its Agent Wallet and its stake, holders.mjs) when it votes; when the
//     round closes every voter is read again and counts with the smaller of the two, so buying to vote and selling after
//     gains nothing. One vote per wallet per round; a later signature replaces the earlier one
//   · a round closes on Monday 00:00 UTC; its result is sealed (server/seal.mjs) and kept with every vote and its weight
//   · free, and no rewards of any kind (owner's rule: no new prizes)
//   GET  /api/agora                    the open round with its tally (and ?address= your vote), the last closed rounds
//   POST /api/agora/vote               { round, choice, issuedAt, signature, address }
//   POST /api/agora/round              admins: { question, options: [{ key, title, line }], closesAt? } opens the next round
import { getAddress, isAddress, verifyTypedData, TypedDataEncoder } from "ethers";
import { HttpError } from "./api.mjs";

const FILE = "agora.json";   // { rounds: [{ id, question, options, opensAt, closesAt, votes: { addr: {...} }, closed, result }] }
const DOMAIN = { name: "Troya Agora", version: "1", chainId: 4663 };
const TYPES = { Vote: [{ name: "round", type: "uint32" }, { name: "choice", type: "string" }, { name: "issuedAt", type: "uint64" }] };
const DAY = 86_400_000, WEEK = 7 * DAY;
const lc = (s) => String(s || "").toLowerCase();
let store = null, busy = false;

export const agoraTypedData = { domain: DOMAIN, types: TYPES, primaryType: "Vote" };
const nextMonday = (ms) => { const d = new Date(ms); const day = d.getUTCDay(); const add = ((8 - day) % 7) || 7; return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add); };

// the first round (30 Nov 2026): the V11 phases not built yet that a holder would feel most
export const FIRST = {
  question: "Which V11 phase should ship next?",
  options: [
    { key: "loom", title: "Loom: scheduled buys", line: "Buy on a schedule from your own wallet, with Troya Gate run again before every buy." },
    { key: "laertes", title: "Laertes: orders that wait for your price", line: "Limit buys and sells, take-profit, stop-loss, trailing stop, each re-checked by the Gate when it fires." },
    { key: "eurycleia", title: "Eurycleia: lifetime profit and loss", line: "One ledger across Robinhood Chain, Base, Arbitrum and Hyperliquid, every lot counted right." },
    { key: "xenia", title: "Xenia: your agent, your account", line: "The Agent Wallet moves into your own account, with its limits written on chain." },
    { key: "olivebed", title: "Olive Bed: vault mode", line: "On your own Safe: sends to new addresses wait, with a cancel button in Telegram." },
    { key: "nausicaa", title: "Nausicaa: a fresher look", line: "A fresh coat for troya.codes and the app." },
  ],
};

// phases that went live after a round offering them had opened (Nausicaa shipped 4 Dec, round 2 opened 7 Dec with it still
// listed): the page says so beside the option, a win for one is shown as already live, and the next round leaves them out
export const SHIPPED = { nausicaa: "4 Dec 2026", eurycleia: "21 Dec 2026", loom: "22 Dec 2026", laertes: "22 Dec 2026" };

let weightOverride = null;   // tests only
async function weightOf(address) {
  if (weightOverride) return weightOverride(address);
  const h = await (await import("./holders.mjs")).holderOf(address).catch(() => null);
  return h ? Math.max(0, Math.floor(Number(h.balance) || 0)) : null;
}
function tally(r, final = false) {
  const per = Object.fromEntries(r.options.map((o) => [o.key, { key: o.key, title: o.title, voters: 0, weight: 0 }]));
  for (const v of Object.values(r.votes || {})) {
    const w = final ? Math.min(v.weight, v.weightAtClose ?? v.weight) : v.weight;
    if (!per[v.choice] || !(w > 0)) continue;
    per[v.choice].voters++; per[v.choice].weight += w;
  }
  const total = Object.values(per).reduce((a, x) => a + x.weight, 0);
  const list = Object.values(per).map((x) => ({ ...x, pct: total ? Math.round((x.weight / total) * 1000) / 10 : 0 })).sort((a, b) => b.weight - a.weight);
  return { options: list, voters: Object.values(per).reduce((a, x) => a + x.voters, 0), weight: total };
}
const pubRound = (r, address = null, final = false) => ({
  id: r.id, question: r.question, opensAt: r.opensAt, closesAt: r.closesAt, closed: !!r.closed,
  options: r.options.map((o) => ({ ...o, shipped: SHIPPED[o.key] || null })), tally: tally(r, final || !!r.closed),
  result: r.result ? { ...r.result, ...(r.result.winner && SHIPPED[r.result.winner.key] ? { winner: { ...r.result.winner, shipped: SHIPPED[r.result.winner.key] } } : {}) } : null,
  ...(address && r.votes?.[lc(address)] ? { yourVote: { choice: r.votes[lc(address)].choice, weight: r.votes[lc(address)].weight, at: r.votes[lc(address)].at } } : {}),
});

async function ensureRound() {
  const d = await store.readJson(FILE, { rounds: [] });
  if (d.rounds.some((r) => !r.closed)) return d;
  if (!d.rounds.length) {
    const now = Date.now();
    await store.update(FILE, { rounds: [] }, (x) => { x.rounds ||= []; if (!x.rounds.length) x.rounds.push({ id: 1, ...FIRST, opensAt: now, closesAt: nextMonday(now), votes: {} }); return x; });
    return store.readJson(FILE, { rounds: [] });
  }
  return d;
}

async function vote({ round, choice, issuedAt, signature, address }) {
  if (!isAddress(String(address || ""))) throw new HttpError(400, "address must be the wallet that signed.");
  const A = getAddress(lc(address));
  const d = await ensureRound();
  const r = d.rounds.find((x) => x.id === Number(round));
  if (!r) throw new HttpError(404, "No such round.");
  if (r.closed || Date.now() >= r.closesAt) throw new HttpError(409, "This round has closed.");
  const m = { round: Number(round), choice: String(choice || ""), issuedAt: Math.round(Number(issuedAt || 0)) };
  if (!r.options.some((o) => o.key === m.choice)) throw new HttpError(400, "That is not one of this round's options.");
  if (!m.issuedAt || Math.abs(Date.now() / 1000 - m.issuedAt) > 3600) throw new HttpError(400, "issuedAt must be the signing time in seconds (within the last hour).");
  let ok = false;
  try { ok = lc(verifyTypedData(DOMAIN, TYPES, m, signature)) === lc(A); } catch { ok = false; }
  if (!ok) {
    const { contractWalletSignedHash } = await import("./sigcheck.mjs");
    ok = await contractWalletSignedHash(A, TypedDataEncoder.hash(DOMAIN, TYPES, m), signature, 4663).catch(() => false);
  }
  if (!ok) throw new HttpError(403, "The signature does not match this vote and wallet.");
  const prev = r.votes?.[lc(A)];
  if (prev && prev.issuedAt >= m.issuedAt) throw new HttpError(409, "A newer vote from this wallet is already counted.");
  const weight = await weightOf(A);
  if (weight == null) throw new HttpError(503, "Could not read this wallet's $TROYA right now. Try again in a minute.");
  if (!(weight >= 1)) throw new HttpError(403, "Agora is for $TROYA holders: this wallet holds none (staked $TROYA counts too).");
  await store.update(FILE, { rounds: [] }, (x) => { const rr = x.rounds.find((y) => y.id === r.id); rr.votes ||= {}; rr.votes[lc(A)] = { choice: m.choice, weight, issuedAt: m.issuedAt, at: Date.now(), signature }; return x; });
  const fresh = (await store.readJson(FILE, { rounds: [] })).rounds.find((y) => y.id === r.id);
  return { ok: true, round: pubRound(fresh, A) };
}

// Monday 00:00 UTC: every voter read again, the smaller weight counts, the result sealed, the next round opened with the
// same options minus the winner (an admin can open a different one instead)
async function closeDue() {
  if (busy || !store) return;
  busy = true;
  try {
    const d = await store.readJson(FILE, { rounds: [] });
    const r = d.rounds.find((x) => !x.closed && Date.now() >= x.closesAt);
    if (!r) return;
    const reread = {};
    for (const a of Object.keys(r.votes || {})) reread[a] = await weightOf(a);
    const done = { ...r, votes: Object.fromEntries(Object.entries(r.votes || {}).map(([a, v]) => [a, { ...v, weightAtClose: reread[a] ?? v.weight }])) };
    const t = tally(done, true);
    const winner = t.weight > 0 ? t.options[0] : null;
    const result = { at: Date.now(), winner: winner ? { key: winner.key, title: winner.title, pct: winner.pct } : null, voters: t.voters, weight: t.weight };
    const { seal } = await import("./seal.mjs");
    const receipt = await seal("agora", `round-${r.id}`, { id: r.id, question: r.question, tally: t }).catch(() => null);
    if (receipt?.hash) result.receipt = { hash: receipt.hash, seq: receipt.seq };
    const now = Date.now();
    const rest = r.options.filter((o) => (!winner || o.key !== winner.key) && !SHIPPED[o.key]);
    await store.update(FILE, { rounds: [] }, (x) => {
      const i = x.rounds.findIndex((y) => y.id === r.id);
      x.rounds[i] = { ...done, closed: true, result };
      if (!x.rounds.some((y) => !y.closed) && rest.length >= 2) x.rounds.push({ id: r.id + 1, question: r.question, options: rest, opensAt: now, closesAt: nextMonday(now), votes: {} });
      x.rounds = x.rounds.slice(-30);
      return x;
    });
    import("./community.mjs").then((C) => C.notifyAdmins(`<b>Agora round ${r.id} closed</b>\n${winner ? `${winner.title}: ${winner.pct}% of the weight${SHIPPED[winner.key] ? ` (already live since ${SHIPPED[winner.key]})` : ""}` : "No votes"} · ${t.voters} voter${t.voters === 1 ? "" : "s"}`)).catch(() => {});
  } finally { busy = false; }
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/agora", async ({ query }) => {
    const d = await ensureRound();
    const addr = isAddress(String(query?.address || "")) ? query.address : null;
    const open = d.rounds.find((x) => !x.closed);
    return { name: "Agora", rule: "One signed vote per $TROYA holder per round, weighted by the $TROYA held (staked counts), read again at the close: the smaller counts. Free, no rewards.",
      sign: { ...agoraTypedData, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }], ...TYPES } },
      open: open ? pubRound(open, addr) : null, closed: d.rounds.filter((x) => x.closed).slice(-6).reverse().map((x) => pubRound(x, null, true)) };
  }, { weight: 1, perMin: 60 });
  r.post("/api/agora/vote", async ({ body }) => vote(body || {}), { weight: 2, perMin: 10 });
  r.post("/api/agora/round", async ({ req, body }) => {
    const { isAdminAddr } = await import("./chat.mjs");
    const { requireSession } = await import("./auth.mjs");
    const s = requireSession(req);
    if (!isAdminAddr(s.address)) throw new HttpError(403, "Admins only.");
    const opts = (Array.isArray(body?.options) ? body.options : []).map((o) => ({ key: String(o.key || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24), title: String(o.title || "").slice(0, 80), line: String(o.line || "").slice(0, 200) })).filter((o) => o.key && o.title);
    if (opts.length < 2) throw new HttpError(400, "At least two options.");
    const now = Date.now(), closesAt = Number(body?.closesAt) > now ? Number(body.closesAt) : nextMonday(now);
    await store.update(FILE, { rounds: [] }, (x) => { for (const y of x.rounds) if (!y.closed) { y.closed = true; y.result = { at: now, replaced: true }; } x.rounds.push({ id: (x.rounds.at(-1)?.id || 0) + 1, question: String(body?.question || FIRST.question).slice(0, 140), options: opts, opensAt: now, closesAt, votes: {} }); return x; });
    return { ok: true };
  }, { weight: 1, perMin: 5 });
  setInterval(() => closeDue().catch((e) => console.warn("[agora]", e.message)), 10 * 60_000).unref?.();
}

export const _test = { vote, tally, closeDue, ensureRound, nextMonday, pubRound, setStore: (s) => { store = s; }, setWeight: (f) => { weightOverride = f; }, DOMAIN, TYPES };
