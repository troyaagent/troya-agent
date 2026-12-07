// Dev Radar (owner's idea, 7 Dec 2026; plan in docs/devradar/PLAN.md). The Dj case showed it: one wallet trail read by
// hand (exchange → personal wallets → launch wallets) told the group in an hour that a "supporter" had launched six coins
// and left every one. This reads that trail for every Pons launch on Robinhood Chain, all the time.
//
// Two layers, never mixed on the page:
//   PROVEN      every Pons launch (factory v2 TokenLaunched, v3 TokenLaunchedInstant) and its deployer, grouped by the
//               personal wallet that first funded it (its "hub"): one dev, many launch wallets. A funder that has sent
//               thousands of transactions is a service (a bridge solver, an exchange, a batch sender): the trail stops
//               there and the deployer stands alone. Each group gets a report card from what the dev did with each coin in
//               its first day (devtrack.coinStory): dumped within the hour, sold out on day one, held, burned, graduated.
//   PREDICTION  a hub of a dev who launched before sends ETH to a fresh wallet: that is how this dev starts a launch, so
//               the radar says "likely <dev>, N% confidence". When that wallet launches a coin the prediction is PROVEN;
//               after 72 hours without a launch it is EXPIRED. Hits, misses and the known-dev launches it did not see coming
//               are all counted in public, like the Record.
// Reads only. Nothing here trades, signs or holds anything, and no real names: a dev is a wallet group and its chain record.
import { getAddress, isAddress } from "ethers";

const RPC = process.env.ROBINHOOD_WIDE_RPC || "https://rpc.mainnet.chain.robinhood.com";
const FACTORY = "0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e";
const T_LAUNCH = "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607";   // topics [sig, token, curve, deployer]
const FACTORY_V3 = "0x134216de473810945cd63d6c874e7a5c42e64ced";
const T_LAUNCH_V3 = "0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331"; // topics [sig, token, deployer]
const BPS = 9.5;                                  // Robinhood Chain makes about 9.5 blocks a second
const BACKFILL_DAYS = Number(process.env.DEVRADAR_DAYS) || 30;
const SPAN = 1_000_000;                           // log reads in slices of 1M blocks (a busy month is thousands of launches)
const SERVICE_NONCE = 3000;                       // a funder past this many transactions is a service, not a person
const PRED_TTL = 72 * 3600_000;
const TICK = 120_000;
const WORK_MS = 70_000;                            // time a tick may spend on funding and story reads
const FILE = "devradar.json";
const lc = (s) => String(s || "").toLowerCase();
const hex = (n) => "0x" + Number(n).toString(16);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

let store = null, st = null, busy = false, saving = null;
const blank = () => ({ lastBlock: 0, fromBlock: 0, radarFrom: 0, headAt: 0, launches: {}, devs: {}, nonces: {}, stories: {}, preds: [], unpredicted: [], watch: {}, updatedAt: 0 });

// the official RPC answers "Too Many Requests" when read fast: back off and try again, a little longer each time
async function rpc(method, params) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(25_000) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || "RPC error");
      return j.result;
    } catch (e) { if (i === 5) throw e; await new Promise((ok) => setTimeout(ok, (/too many/i.test(e.message) ? 4000 : 800) * (i + 1))); }
  }
}
const bs = async (q) => {
  const key = process.env.BLOCKSCOUT_API_KEY;
  if (!key) return null;
  const j = await fetch(`https://api.blockscout.com/4663/api?apikey=${key}&${q}`, { signal: AbortSignal.timeout(25_000) }).then((r) => r.json()).catch(() => null);
  return Array.isArray(j?.result) ? j.result : j?.message === "No records found" ? [] : null;
};
async function load() { st ||= { ...blank(), ...(await store.readJson(FILE, blank())) }; return st; }
function save() { saving ||= new Promise((ok) => setTimeout(async () => { saving = null; st.updatedAt = Date.now(); await store.writeJson(FILE, st).catch(() => {}); ok(); }, 1500)); return saving; }
const atOf = (block) => Math.round(st.headAt - ((st.lastBlock - block) / BPS) * 1000);

/* ---------------- launch index ---------------- */
async function indexLaunches() {
  const head = Number(BigInt(await rpc("eth_blockNumber", [])));
  if (!st.lastBlock) { st.fromBlock = Math.max(27_000_000, head - Math.round(BACKFILL_DAYS * 86400 * BPS)); st.lastBlock = st.fromBlock - 1; st.radarFrom = head; }
  const fresh = [];
  for (let from = st.lastBlock + 1; from <= head; from += SPAN) {
    const to = Math.min(head, from + SPAN - 1);
    const [v2, v3] = await Promise.all([
      rpc("eth_getLogs", [{ address: FACTORY, topics: [T_LAUNCH], fromBlock: hex(from), toBlock: hex(to) }]),
      from + SPAN > 127_500_000 ? rpc("eth_getLogs", [{ address: FACTORY_V3, topics: [T_LAUNCH_V3], fromBlock: hex(Math.max(from, 127_500_000)), toBlock: hex(to) }]) : [],
    ]);
    for (const l of v2 || []) fresh.push({ token: "0x" + l.topics[1].slice(26), dev: "0x" + l.topics[3].slice(26), block: Number(l.blockNumber), tx: l.transactionHash });
    for (const l of v3 || []) fresh.push({ token: "0x" + l.topics[1].slice(26), dev: "0x" + l.topics[2].slice(26), block: Number(l.blockNumber), tx: l.transactionHash, v3: true });
    st.lastBlock = to;
    if (to < head) await new Promise((ok) => setTimeout(ok, 1500));   // a backfill reads gently
  }
  st.headAt = Date.now();
  for (const f of fresh) {
    const k = lc(f.token);
    if (st.launches[k]) continue;
    st.launches[k] = { dev: lc(f.dev), block: f.block, tx: f.tx, v3: !!f.v3, at: atOf(f.block) };
    st.devs[lc(f.dev)] ||= { fund: undefined };
    onLaunch(k, st.launches[k]);
  }
  return fresh.length;
}

/* ---------------- who funded a deployer, and whether that funder is a person ---------------- */
async function nonceOf(a) {
  const k = lc(a);
  if (st.nonces[k]?.at > Date.now() - 7 * 86400_000) return st.nonces[k].n;
  const n = Number(BigInt((await rpc("eth_getTransactionCount", [a, "latest"])) || 0));
  st.nonces[k] = { n, at: Date.now() };
  return n;
}
// Blockscout first: one call answers most wallets (their first transaction is the ETH that funded them).
// When ETH arrived inside a contract call first (a bridge or an exchange batch), fall back to the archive search.
async function fastFund(dev) {
  const [txs, ints] = await Promise.all([
    bs(`module=account&action=txlist&address=${dev}&startblock=0&endblock=99999999&sort=asc&page=1&offset=3`),
    bs(`module=account&action=txlistinternal&address=${dev}&startblock=0&endblock=99999999&sort=asc&page=1&offset=1`),
  ]);
  const t = txs?.[0];
  if (!t || ints == null) return null;
  if (ints[0] && Number(ints[0].blockNumber) <= Number(t.blockNumber)) return null;
  if (lc(t.to) !== dev || t.isError === "1" || BigInt(t.value || "0") === 0n) return null;
  return { block: Number(t.blockNumber), funder: lc(t.from), tx: t.hash, how: "direct" };
}
async function fundDev(dev) {
  const d = st.devs[dev] ||= {};
  if (d.fund !== undefined) return d.fund;
  const head = st.lastBlock;
  let f = await fastFund(dev).catch(() => null);
  if (!f) { const A = await import("./assay.mjs"); f = await A.fundingOf(dev, head).catch(() => null); }
  let hub = null;
  if (f?.funder && f.how === "direct") hub = (await nonceOf(f.funder).catch(() => SERVICE_NONCE + 1)) <= SERVICE_NONCE ? lc(f.funder) : null;
  d.fund = f ? { funder: f.funder || null, via: f.via || null, how: f.how, block: f.block, tx: f.tx || null, hub } : null;
  return d.fund;
}
// the group a deployer belongs to: its personal funder, else itself
const groupOf = (dev) => st.devs[lc(dev)]?.fund?.hub || lc(dev);
function groups() {
  const g = new Map();
  for (const [token, l] of Object.entries(st.launches)) {
    const k = groupOf(l.dev);
    const x = g.get(k) || { key: k, wallets: new Set(), coins: [] };
    x.wallets.add(l.dev); x.coins.push(token); g.set(k, x);
  }
  return g;
}

/* ---------------- what the dev did with each coin (cached for good once a coin is a day old) ---------------- */
async function storyOf(token) {
  const l = st.launches[token];
  if (!l) return null;
  const s = st.stories[token];
  if (s && !s.young) return s;
  const T = await import("./devtrack.mjs");
  const r = await T.coinStory(token, l.dev, l.block).catch(() => null);
  if (r) st.stories[token] = { status: r.status, graduated: r.graduated, young: r.young, outTx: r.outTx || null };
  return st.stories[token] || null;
}
const SCORE = (c) => {
  const n = c.total;
  if (!n) return null;
  const v = 50 + 12 * c.grads + 3 * c.burned + 4 * c.held - 18 * c.dumped - 9 * c.sold - (n >= 4 && !c.grads ? 6 : 0);
  return Math.max(0, Math.min(100, Math.round(v)));
};
const LABEL = (score, n) => (score == null ? "new" : n < 2 ? "one launch" : score >= 70 ? "builder" : score <= 30 ? "dumper" : "mixed");
async function card(key, { deep = true, gmap = null } = {}) {
  const g = (gmap || groups()).get(key);
  if (!g) return null;
  const M = await import("./market.mjs").catch(() => null);
  const coins = [];
  for (const token of g.coins.sort((a, b) => st.launches[b].block - st.launches[a].block).slice(0, 40)) {
    const l = st.launches[token];
    const s = deep ? await storyOf(token) : st.stories[token] || null;
    const row = M?.indexRow?.(token) || null;
    coins.push({ token: getAddress(token), dev: getAddress(l.dev), at: l.at, v3: l.v3, symbol: row?.symbol || null, name: row?.name || null, mcapUsd: row?.mcapUsd ?? null,
      status: s?.status || null, graduated: !!s?.graduated, young: s?.young ?? null, outTx: s?.outTx || null });
  }
  const c = { total: coins.length, grads: coins.filter((x) => x.graduated).length, dumped: coins.filter((x) => x.status === "dumped").length, sold: coins.filter((x) => x.status === "sold-day1").length,
    held: coins.filter((x) => x.status === "held").length, burned: coins.filter((x) => x.status === "burned").length, read: coins.filter((x) => x.status).length };
  const score = c.read ? SCORE({ ...c, total: c.read }) : null;
  const hubFund = key && st.devs[key]?.fund ? st.devs[key].fund : null;
  const preds = st.preds.filter((p) => p.group === key).slice(-10).reverse();
  return { key: getAddress(key), hub: [...g.wallets].some((w) => w !== key) ? getAddress(key) : null, wallets: [...g.wallets].map((w) => getAddress(w)), counts: c, score, label: LABEL(score, c.total),
    coins, firstAt: Math.min(...coins.map((x) => x.at)), lastAt: Math.max(...coins.map((x) => x.at)), hubFunding: hubFund, predictions: preds };
}

/* ---------------- the radar: known devs funding fresh wallets ---------------- */
function watchList() {
  const out = [];
  for (const [k, g] of groups()) if (g.coins.length >= 2) out.push({ key: k, n: g.coins.length, last: Math.max(...g.coins.map((t) => st.launches[t].block)), addrs: [k, ...[...g.wallets].filter((w) => w !== k)].slice(0, 2) });
  return out.sort((a, b) => b.last - a.last).slice(0, Number(process.env.DEVRADAR_WATCH) || 120);
}
async function radarTick() {
  const list = watchList();
  if (!list.length) return;
  const per = 15, startAt = (st.watchCursor || 0) % list.length;
  st.watchCursor = startAt + per;
  for (const w of list.slice(startAt, startAt + per)) {
    for (const addr of w.addrs) {
      const since = st.watch[addr] || st.lastBlock - Math.round(6 * 3600 * BPS);
      const txs = await bs(`module=account&action=txlist&address=${addr}&startblock=${since + 1}&endblock=99999999&sort=asc&page=1&offset=200`);
      if (!txs) continue;
      for (const t of txs) {
        if (lc(t.from) !== addr || t.isError === "1" || BigInt(t.value || "0") === 0n || !t.to) continue;
        const to = lc(t.to);
        if (st.launches[to] || st.preds.some((p) => p.to === to) || st.devs[to]?.fund) continue;
        const code = await rpc("eth_getCode", [to, "latest"]).catch(() => "0x");
        if (code && code !== "0x") continue;
        const n = await nonceOf(to).catch(() => 99);
        if (n > 3) continue;          // not a fresh wallet
        const eth = Number(BigInt(t.value)) / 1e18;
        const conf = Math.min(88, 30 + 11 * Math.min(w.n, 5));
        st.preds.push({ id: t.hash, group: w.key, from: addr, to, eth: +eth.toFixed(5), block: Number(t.blockNumber), at: Number(t.timeStamp) * 1000, conf, status: "open" });
      }
      if (txs.length) st.watch[addr] = Math.max(st.watch[addr] || 0, ...txs.map((t) => Number(t.blockNumber)));
      else st.watch[addr] = Math.max(st.watch[addr] || 0, st.lastBlock);
    }
  }
  const now = Date.now();
  for (const p of st.preds) if (p.status === "open" && now - p.at > PRED_TTL) { p.status = "expired"; p.closedAt = now; }
  if (st.preds.length > 3000) st.preds = st.preds.slice(-3000);
}
// a new coin: a prediction it fulfils turns PROVEN; a known dev's launch nobody predicted is counted as unseen
function onLaunch(token, l) {
  const p = st.preds.find((x) => x.status === "open" && x.to === l.dev);
  if (p) { p.status = "proven"; p.coin = token; p.provenAt = l.at; p.closedAt = Date.now(); queueFund.add(l.dev); return; }
  // the backfill is history: its deployers are read repeat devs first (workQueues); only live launches queue here
  if (l.block > (st.radarFrom || 0)) { queueFund.add(l.dev); pendingCheck.add(token); }
}
const queueFund = new Set(), pendingCheck = new Set();
async function workQueues() {
  // each tick spends at most WORK_MS here, so it always reaches the radar and saves (a restart keeps what was read)
  const until = Date.now() + WORK_MS, late = () => Date.now() > until;
  // funding reads for new deployers, then: a known group's launch that the radar missed
  let n = 0;
  for (const dev of queueFund) { queueFund.delete(dev); await fundDev(dev).catch(() => null); if (++n >= 12 || late()) break; }
  for (const token of pendingCheck) {
    const l = st.launches[token];
    if (!l || st.devs[l.dev]?.fund === undefined) continue;
    pendingCheck.delete(token);
    const k = groupOf(l.dev), g = groups().get(k);
    if (l.block > (st.radarFrom || 0) && g && g.coins.length >= 2 && k !== l.dev) st.unpredicted.push({ coin: token, group: k, dev: l.dev, at: l.at });
  }
  if (st.unpredicted.length > 2000) st.unpredicted = st.unpredicted.slice(-2000);
  // repeat deployers first, so the report cards fill in where they matter
  const repeat = new Map();
  for (const l of Object.values(st.launches)) repeat.set(l.dev, (repeat.get(l.dev) || 0) + 1);
  for (const [dev, c] of [...repeat.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1])) {
    if (st.devs[dev]?.fund !== undefined) continue;
    if (late()) break;
    await fundDev(dev).catch(() => null);
    if (++n >= 40) break;
  }
  let m = 0;
  for (const g of [...groups().values()].filter((x) => x.coins.length >= 2).sort((a, b) => b.coins.length - a.coins.length)) {
    for (const token of g.coins) { const s = st.stories[token]; if (s && !s.young) continue; if (late()) return; await storyOf(token); if (++m >= 30) break; }
    if (m >= 30) break;
  }
}
async function tick() {
  if (busy) return;
  busy = true;
  try {
    await load();
    await indexLaunches();
    await save();
    await workQueues();
    await radarTick();
    await save();
  } catch (e) { console.warn("[devradar]", e.message); } finally { busy = false; }
}

function accuracy() {
  const proven = st.preds.filter((p) => p.status === "proven").length, expired = st.preds.filter((p) => p.status === "expired").length;
  const open = st.preds.filter((p) => p.status === "open").length, unseen = st.unpredicted.length;
  return { proven, expired, open, unseen, hitRate: proven + expired ? Math.round((100 * proven) / (proven + expired)) : null, caught: proven + unseen ? Math.round((100 * proven) / (proven + unseen)) : null };
}
const pubPred = (p) => ({ ...p, from: getAddress(p.from), to: getAddress(p.to), group: getAddress(p.group), coin: p.coin ? getAddress(p.coin) : null });

export async function register(r, ctx) {
  store = ctx.store;
  const { HttpError } = await import("./api.mjs");
  r.get("/api/devradar", async () => {
    await load();
    const gmap = groups(), gs = [...gmap.values()].filter((g) => g.coins.length >= 2);
    const cards = (await Promise.all(gs.slice(0, 600).map((g) => card(g.key, { deep: false, gmap })))).filter((c) => c && c.score != null);
    const byScore = cards.filter((c) => c.counts.read >= 2);
    return {
      updatedAt: st.updatedAt, indexed: { launches: Object.keys(st.launches).length, devs: Object.keys(st.devs).length, repeatDevs: gs.length, fromBlock: st.fromBlock, lastBlock: st.lastBlock, days: BACKFILL_DAYS },
      accuracy: accuracy(),
      predictions: st.preds.filter((p) => p.status === "open").slice(-40).reverse().map(pubPred),
      proven: st.preds.filter((p) => p.status === "proven").slice(-20).reverse().map(pubPred),
      expired: st.preds.filter((p) => p.status === "expired").slice(-10).reverse().map(pubPred),
      builders: byScore.sort((a, b) => b.score - a.score || b.counts.grads - a.counts.grads).slice(0, 15).map(slim),
      dumpers: byScore.filter((c) => c.score <= 40).sort((a, b) => a.score - b.score || b.counts.dumped - a.counts.dumped).slice(0, 15).map(slim),
      note: "Proven: launches and the wallets that funded them, read from Robinhood Chain. Predictions: a known dev's funding wallet sent ETH to a fresh wallet; graded when that wallet launches (proven) or after 72 hours (expired). Reads only, not advice.",
    };
  }, { weight: 2, perMin: 30 });
  r.get("/api/devradar/:address", async ({ params }) => {
    await load();
    const a = lc(params.address);
    if (!isAddress(a)) throw new HttpError(400, "Send a coin, deployer or wallet address (0x + 40 hex characters).");
    let key = st.launches[a] ? groupOf(st.launches[a].dev) : st.devs[a] ? groupOf(a) : null;
    if (!key) key = [...groups().keys()].find((k) => k === a) || null;
    if (!key && st.launches[a] === undefined) {
      // not indexed yet (older than the backfill, or not a Pons coin): read its launches straight from the chain
      const T = await import("./devtrack.mjs");
      const ls = await T.launchesOf(a).catch(() => []);
      for (const l of ls) { const k = lc(l.token); st.launches[k] ||= { dev: lc(l.dev), block: l.block, tx: l.tx, v3: !!l.v3, at: atOf(l.block) }; }
      if (ls.length) { st.devs[a] ||= {}; key = a; }
    }
    if (!key) return { found: false, address: getAddress(a), note: "No Pons launch found for this address in the radar's window." };
    if (st.devs[key] && st.devs[key].fund === undefined) await fundDev(key).catch(() => null);
    const c = await card(groupOf(key), { deep: true });
    save();
    return { found: !!c, ...c };
  }, { weight: 3, perMin: 20 });
  if (process.env.DEVRADAR === "0") return;
  setTimeout(() => tick(), 45_000).unref?.();
  setInterval(() => tick(), TICK).unref?.();
}
const slim = (c) => ({ key: c.key, label: c.label, score: c.score, counts: c.counts, wallets: c.wallets.length, lastAt: c.lastAt, top: c.coins.slice(0, 3).map((x) => ({ token: x.token, symbol: x.symbol, status: x.status, graduated: x.graduated })) });
export const _test = { load, groups, card, accuracy, setStore: (s) => { store = s; }, state: () => st };
