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
const RADAR_MS = 30_000;                           // time a tick may spend watching known devs' funding wallets
const FILE = "devradar.json";
const lc = (s) => String(s || "").toLowerCase();
const hex = (n) => "0x" + Number(n).toString(16);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

let store = null, st = null, busy = false, saving = null, ticks = 0;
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
// point reads (a nonce, a contract's code, one transaction) go through the server's shared RPC: the paid node first, then the
// free ones. The official RPC above is kept for the wide eth_getLogs spans of the launch index, where it is the only one.
const pr = async (method, params) => (await import("./robinhood.mjs")).rpc("robinhood", method, params, { timeoutMs: 12_000 });
// one slow read must not hold up a whole tick: give up on it after `ms` (it may still finish and fill in later)
const capped = (p, ms = 20_000) => Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), ms))]);
// Blockscout PRO answers a burst with "rate limit" (or an empty body): wait and ask again, a little longer each time
const bs = async (q) => {
  const key = process.env.BLOCKSCOUT_API_KEY;
  if (!key) return null;
  for (let i = 0; i < 4; i++) {
    const j = await fetch(`https://api.blockscout.com/4663/api?apikey=${key}&${q}`, { signal: AbortSignal.timeout(25_000) }).then((r) => r.json()).catch(() => null);
    if (Array.isArray(j?.result)) return j.result;
    if (/^No (records|transactions|internal transactions|token transfers) found/i.test(j?.message || "")) return [];
    await new Promise((ok) => setTimeout(ok, 700 * (i + 1)));
  }
  return null;
};
async function load() {
  if (st) return st;
  st = { ...blank(), ...(await store.readJson(FILE, blank())) };
  // stories read before 7 Dec 2026 credited v3 coins (open straight in a pool) as graduated: take that credit back
  for (const [t, x] of Object.entries(st.stories)) if (st.launches[t]?.v3 && x.graduated) x.graduated = false;
  // the end-block bug (fixed 7 Dec 2026): funders it marked unknown are read again, and the radar reads its last 6 hours again
  st.preds = st.preds.filter((p) => !(p.kind === "fresh" && p.status === "open" && p.eth < 0.002));
  // misses recorded before 7 Dec 2026 05:30 UTC: a miss that fulfilled an open call is proven; a mid-burst coin is no miss
  // the backtest before 7 Dec 2026 06:00 UTC could count a dev's own swap proceeds as a top-up: run it again
  if (![2, 3, 4].includes(st.btV)) { delete st.backtest; delete st.backtestTry; st.btV = 2; }
  // 9 Dec 2026: the backtest now reads occasional devs too and splits top-ups by how busy the dev was; run it again soon
  // (the old one stays shown until then)
  if (st.btV !== 4) { if (st.backtest) st.backtest.ranAt = 0; delete st.backtestTry; st.btV = 4; }
  // open top-up calls the radar read only after their launch: "late", and the launch stays a miss. The 11:27 UTC deploy on
  // 7 Dec 2026 counted four such calls as proven; they are moved to late here and their launches go back to the misses.
  if (st.lateV !== 1) {
    const cut = Date.parse("2026-12-07T11:25:00Z");
    for (const p of st.preds.filter((x) => x.kind === "topup" && x.status === "proven" && !x.seenAt && (x.closedAt || 0) >= cut)) {
      p.status = "late";
      const l = st.launches[p.coin];
      if (l && !st.unpredicted.some((u) => u.coin === p.coin)) st.unpredicted.push({ coin: p.coin, group: p.group, dev: l.dev, at: l.at });
    }
    st.lateV = 1;
  }
  // a call proven by a re-grade long after its launch (more than 30 minutes) with no record of when the radar first saw it
  // cannot show it was seen in time: late, and its launch counts as a miss
  // late calls the radar made from history or before it watched the dev were not calls at all: dropped (their launches
  // stay among the misses)
  if (st.lateV2 !== 2) {
    // a late call read more than LIVE_MS after its top-up was not a live watch (history, or a dev not yet watched): dropped;
    // and at most one late call per launch
    const seen = new Set();
    st.preds = st.preds.filter((p) => {
      if (p.status !== "late") return true;
      if ((p.seenAt || p.closedAt || 0) - p.at > LIVE_MS) return false;
      const k = `${p.group}:${p.coin}`;
      if (seen.has(k)) return false;
      seen.add(k); return true;
    });
    st.lateV2 = 2;
  }
  if (st.lateV !== 2) {
    for (const p of st.preds.filter((x) => x.status === "proven" && !x.seenAt && (x.closedAt || 0) - (x.provenAt || 0) > 30 * 60_000)) {
      p.status = "late";
      const l = st.launches[p.coin];
      if (l && !st.unpredicted.some((u) => u.coin === p.coin)) st.unpredicted.push({ coin: p.coin, group: p.group, dev: l.dev, at: l.at });
    }
    st.lateV = 2;
  }
  for (const p of st.preds.filter((x) => GROUP_KINDS.has(x.kind) && x.status === "open")) {
    const done = (groups().get(p.group)?.coins || []).map((t) => [t, st.launches[t]]).filter(([, l]) => (p.kind === "cashout" ? l.block > p.block : l.block >= p.block) && l.at - p.at <= (p.ttl || PRED_TTL)).sort((a, b) => a[1].block - b[1].block)[0];
    if (done) { p.coin = done[0]; p.provenAt = done[1].at; p.closedAt = Date.now(); p.status = p.seenAt && p.seenAt <= done[1].at ? "proven" : "late"; }
  }
  if (st.missV !== 1) {
    const keep = [];
    for (const u of st.unpredicted) {
      const l = st.launches[u.coin];
      if (!l) continue;
      const p = fulfils(u.coin, l);
      if (p) { p.status = "proven"; p.coin = u.coin; p.provenAt = l.at; p.closedAt = Date.now(); continue; }
      if (opensBurst(u.coin, l, u.group)) keep.push(u);
    }
    st.unpredicted = keep;
    st.missV = 1;
  }
  // 9 Dec 2026: misses from devs with fewer than 2 coins before the launch were never watched: take them out
  if (st.missV !== 2) { st.unpredicted = st.unpredicted.filter((u) => { const l = st.launches[u.coin]; return l && knownBefore(u.coin, l, u.group); }); st.missV = 2; }
  if (st.fixV !== 1) {
    for (const d of Object.values(st.devs)) if (d.fund?.how === "unknown") delete d.fund;
    st.watch = {};
    st.fixV = 1;
  }
  return st;
}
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
// how busy a wallet is: Blockscout's transaction count (sent and received, so never below the nonce); the RPC only if
// Blockscout does not answer. Used for "is this funder a service?" (over SERVICE_NONCE) and "is this wallet fresh?" (≤ 3)
async function nonceOf(a) {
  const k = lc(a);
  if (st.nonces[k]?.at > Date.now() - 7 * 86400_000) return st.nonces[k].n;
  const key = process.env.BLOCKSCOUT_API_KEY;
  const c = key ? await fetch(`https://api.blockscout.com/4663/api/v2/addresses/${k}/counters?apikey=${key}`, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
  const n = c?.transactions_count != null ? Number(c.transactions_count) : Number(BigInt((await pr("eth_getTransactionCount", [a, "latest"])) || 0));
  st.nonces[k] = { n, at: Date.now() };
  return n;
}
// Blockscout first: two calls answer most wallets. The first ETH either came in a plain transfer (the sender is the funder)
// or inside a contract call (a bridge fill, an exchange batch, a disperse): then the contract and whoever called it are kept.
// Anything unclear falls back to the archive search in assay.mjs.
async function fastFund(dev) {
  const txs = await bs(`module=account&action=txlist&address=${dev}&startblock=0&endblock=${END_BLOCK}&sort=asc&page=1&offset=3`);
  const ints = txs == null ? null : await bs(`module=account&action=txlistinternal&address=${dev}&startblock=0&endblock=${END_BLOCK}&sort=asc&page=1&offset=5`);
  if (txs == null || ints == null) return null;
  const t = txs[0];
  const i = ints.find((x) => lc(x.to) === dev && x.isError !== "1" && BigInt(x.value || "0") > 0n);
  if (i && (!t || Number(i.blockNumber) <= Number(t.blockNumber))) {
    const p = await pr("eth_getTransactionByHash", [i.transactionHash]).catch(() => null);
    return { block: Number(i.blockNumber), funder: null, via: lc(i.from), viaFrom: p?.from ? lc(p.from) : null, tx: i.transactionHash, how: "contract" };
  }
  if (t && lc(t.to) === dev && t.isError !== "1" && BigInt(t.value || "0") > 0n) return { block: Number(t.blockNumber), funder: lc(t.from), tx: t.hash, how: "direct" };
  return { unclear: true };   // Blockscout answered, but the first ETH is not in its lists (a deposit from Ethereum, say)
}
// the archive search is slow (a binary search over 100M+ blocks): it runs in the background, two at a time, and a dev
// waiting on it is skipped by the queues until it answers, instead of being asked again every tick
let slowRunning = 0;
const slowSet = new Set();   // devs whose archive search is running now (kept out of the saved file)
const stats = { fund: [0, 0], story: [0, 0], slow: 0 };
async function fundDev(dev, { live = false } = {}) {
  const d = st.devs[dev] ||= {};
  if (d.fund !== undefined || slowSet.has(dev)) return d.fund;
  const t0 = Date.now();
  const f = await fastFund(dev).catch(() => null);
  stats.fund[0]++; stats.fund[1] += Date.now() - t0;
  if (!f) return undefined;                 // Blockscout did not answer: ask again next tick
  if (!f.unclear) return settleFund(dev, f);
  // the archive search costs ~50 reads on the free dRPC node that Heel and The Assay also use: only for a dev launching
  // now, one at a time; a backfilled dev that Blockscout cannot explain is recorded as unknown (it groups as itself)
  if (!live) return settleFund(dev, { how: "unknown", funder: null });
  if (slowRunning >= 1) return undefined;
  slowSet.add(dev); slowRunning++; stats.slow++;
  (async () => {
    const A = await import("./assay.mjs");
    const g = await A.fundingOf(dev, st.lastBlock).catch(() => null);
    await settleFund(dev, g);
  })().catch(() => null).finally(() => { slowSet.delete(dev); slowRunning--; });
  return undefined;
}
async function settleFund(dev, f) {
  const d = st.devs[dev] ||= {};
  // the person behind it: a direct sender, or whoever called the contract that paid out (a disperse or batch sender);
  // a bridge solver, an exchange or any wallet past SERVICE_NONCE transactions is a service, never a person
  const who = f?.how === "direct" ? f.funder : f?.how === "contract" && f.viaFrom && f.viaFrom !== dev ? f.viaFrom : null;
  let hub = null;
  if (who) hub = (await nonceOf(who).catch(() => SERVICE_NONCE + 1)) <= SERVICE_NONCE ? lc(who) : null;
  d.fund = f ? { funder: f.funder || null, via: f.via || null, viaFrom: f.viaFrom || null, how: f.how, block: f.block, tx: f.tx || null, hub } : null;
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
// the same reading as devtrack.coinStory (what the dev did with its own buy in the coin's first day), from one Blockscout
// call instead of two wide log reads on the official RPC, which refuses them when the server is busy
const DEAD_TO = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);
async function fastStory(token, dev, born, { HOUR, DAY }, v3 = false) {
  const xs = await bs(`module=account&action=tokentx&contractaddress=${token}&address=${dev}&startblock=${born}&endblock=${born + DAY}&sort=asc&page=1&offset=1000`);
  if (xs == null || xs.length >= 1000) return null;
  let got = 0n, sent = 0n, burned = 0n, outBlock = null, outTx = null;
  for (const x of xs) if (lc(x.to) === dev && lc(x.from) !== dev) got += BigInt(x.value || "0");
  for (const x of xs) {
    if (lc(x.from) !== dev || lc(x.to) === dev) continue;
    const v = BigInt(x.value || "0");
    if (DEAD_TO.has(lc(x.to))) { burned += v; continue; }
    sent += v;
    if (outBlock == null && got > 0n && sent * 10n >= got * 8n) { outBlock = Number(x.blockNumber); outTx = x.hash; }
  }
  const status = got === 0n ? "no-buy" : outBlock != null ? (outBlock - born <= HOUR ? "dumped" : "sold-day1") : burned * 2n >= got ? "burned" : "held";
  return { status, graduated: await graduatedOf(token, v3), young: st.lastBlock - born < DAY, outTx };
}
// Graduated: a v2 coin whose curve filled and moved to a Uniswap v4 pool. A v3 coin opens straight in a pool ("instant"), so
// graduation means nothing there and earns no credit (ponsState reports every v3 coin as graduated). For v2, a coin that never
// sent tokens to the v4 PoolManager has not graduated (one Blockscout call); a coin that did is confirmed by its curve.
const POOL_MANAGER = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
async function graduatedOf(token, v3) {
  if (v3) return false;
  const xs = await bs(`module=account&action=tokentx&contractaddress=${token}&address=${POOL_MANAGER}&sort=asc&page=1&offset=1`);
  if (xs && !xs.length) return false;
  const R = await import("./robinhood.mjs");
  return !!(await R.ponsState(token).catch(() => null))?.graduated;
}
async function storyOf(token) {
  const l = st.launches[token];
  if (!l) return null;
  const s = st.stories[token];
  if (s && !s.young) return s;
  const T = await import("./devtrack.mjs");
  const t0 = Date.now();
  const r = (await fastStory(token, l.dev, l.block, T.BLOCKS, !!l.v3).catch(() => null)) || (await T.coinStory(token, l.dev, l.block).then((x) => x && (l.v3 ? { ...x, graduated: false } : x)).catch(() => null));
  stats.story[0]++; stats.story[1] += Date.now() - t0;
  if (r) st.stories[token] = { status: r.status, graduated: r.graduated, young: r.young, outTx: r.outTx || null, ...(r.young ? { readAt: Date.now() } : {}) };
  return st.stories[token] || null;
}
// what a dev did with its own coins: graduating or still trading (market cap $10K or more) counts most; holding or burning its
// own buy a little (a dead coin held is not building); selling the buy in the first hour or day counts against
const ALIVE_USD = 10_000;
const SCORE = (c) => {
  const n = c.total;
  if (!n) return null;
  const v = 50 + 12 * c.grads + 6 * c.alive + 3 * c.burned + 2 * c.held - 18 * c.dumped - 9 * c.sold - (n >= 4 && !c.grads && !c.alive ? 6 : 0);
  return Math.max(0, Math.min(100, Math.round(v)));
};
const LABEL = (score, n, c) => (score == null ? "new" : n < 2 ? "one launch" : score >= 70 && c.grads + c.alive >= 1 ? "builder" : score <= 30 ? "dumper" : "mixed");
async function card(key, { deep = true, gmap = null } = {}) {
  const g = (gmap || groups()).get(key);
  if (!g) return null;
  const M = await import("./market.mjs").catch(() => null);
  const R = deep ? await import("./robinhood.mjs").catch(() => null) : null;
  const all = g.coins.sort((a, b) => st.launches[b].block - st.launches[a].block);
  const coins = [];
  let metaReads = 0;
  for (const token of all.slice(0, 40)) {
    const l = st.launches[token];
    const s = deep ? await storyOf(token) : st.stories[token] || null;
    const row = M?.indexRow?.(token) || null;
    // a coin that no longer trades is not on the board: read its symbol from the contract once and keep it
    if (!row?.symbol && !l.sym && R && metaReads++ < 20) { const m = await R.tokenMeta(token).catch(() => null); if (m?.symbol && m.symbol !== "?") l.sym = String(m.symbol).slice(0, 24); }
    coins.push({ token: getAddress(token), dev: getAddress(l.dev), at: l.at, v3: l.v3, symbol: row?.symbol || l.sym || null, name: row?.name || null, mcapUsd: row?.mcapUsd ?? null,
      status: s?.status || null, graduated: !!s?.graduated, young: s?.young ?? null, outTx: s?.outTx || null });
  }
  const c = { total: all.length, shown: coins.length, grads: coins.filter((x) => x.graduated).length, dumped: coins.filter((x) => x.status === "dumped").length, sold: coins.filter((x) => x.status === "sold-day1").length,
    held: coins.filter((x) => x.status === "held").length, burned: coins.filter((x) => x.status === "burned").length, read: coins.filter((x) => x.status).length,
    alive: coins.filter((x) => x.status && !x.graduated && x.mcapUsd >= ALIVE_USD).length };
  const score = c.read ? SCORE({ ...c, total: c.read }) : null;
  const hubFund = key && st.devs[key]?.fund ? st.devs[key].fund : null;
  const preds = st.preds.filter((p) => p.group === key).slice(-10).reverse();
  const tool = [...g.wallets].every(isTool);
  return { key: getAddress(key), hub: [...g.wallets].some((w) => w !== key) ? getAddress(key) : null, wallets: [...g.wallets].map((w) => getAddress(w)), counts: c, score: tool ? null : score, label: tool ? "launch contract" : LABEL(score, c.total, c), tool, toolName: tool ? st.devs[lc(key)]?.tool || null : null, smartWallet: [...g.wallets].some((w) => st.devs[w]?.w7702),
    coins, firstAt: Math.min(...all.map((t) => st.launches[t].at)), lastAt: Math.max(...all.map((t) => st.launches[t].at)), hubFunding: hubFund, predictions: preds };
}

/* ---------------- Telegram: followers of a dev group hear its calls (through Medon's follow list) ---------------- */
const notes = [];
const NOTIFY_FRESH = 30 * 60_000;   // a call found late (the first pass reads 6 hours back) is shown on the page, not sent
const SITE = "https://troya.codes", SCAN = "https://robinhoodchain.blockscout.com";
const groupWallets = (key) => { const g = groups().get(key); return [key, ...(g ? [...g.wallets] : [])]; };
async function tellCall(p) {
  const M = await import("./medon.mjs").catch(() => null);
  if (!M?.tellFollowers) return;
  const G = getAddress(p.group), TO = getAddress(p.to);
  const c = await card(lc(p.group), { deep: false }).catch(() => null);
  const record = c?.counts?.read ? ` Its record: sold its buy early on ${c.counts.dumped + c.counts.sold} of ${c.counts.read} coins${c.counts.grads ? `, ${c.counts.grads} graduated` : ""}.` : "";
  if (p.kind === "topup") {
    const B = st.backtest || BACKTEST, o = topupOdds(p.prior);
    const such = o.bucket === "busy" ? `top-ups to devs with ${BUSY_COINS} or more coins already` : o.bucket === "occasional" ? `top-ups to devs with fewer than ${BUSY_COINS} coins` : "such top-ups";
    await M.tellFollowers(groupWallets(p.group), `<b>Dev Radar</b> · a dev you follow (<code>${G}</code>) just received ${p.eth} ETH from another wallet${p.idleH != null ? ` after ${p.idleH} h without a launch` : ""}.${record} In Troya's backtest (${B.window}, updated ${B.at}), a launch followed ${o.within24h}% of ${such} within 24 h (${o.within6h}% within 6 h; ${B.base24h}% at a random moment). Watching for 24 hours. · <a href="${SCAN}/tx/${p.id}">tx</a>`,
      { inline_keyboard: [[{ text: "Dev card", url: `${SITE}/agent#/devradar/${G}` }, { text: "Wallet", url: `${SCAN}/address/${TO}` }]] }).catch(() => 0);
    return;
  }
  if (p.kind === "cashout") {
    const B = CASHOUT_BT;
    await M.tellFollowers(groupWallets(p.group), `<b>Dev Radar</b> · a dev you follow (<code>${G}</code>) just took ${p.eth} ETH back from its own sale or fee claim, ${p.sinceH} h after its last launch.${record} In Troya's backtest (${B.window} to ${B.at}), a launch followed ${B.within24h}% of such cash-outs within 24 h (${B.within6h}% within 6 h; ${B.base24h}% at a random moment in the same 48 h after a launch). Watching for 24 hours. · <a href="${SCAN}/tx/${p.id}">tx</a>`,
      { inline_keyboard: [[{ text: "Dev card", url: `${SITE}/agent#/devradar/${G}` }, { text: "Wallet", url: `${SCAN}/address/${TO}` }]] }).catch(() => 0);
    return;
  }
  await M.tellFollowers(groupWallets(p.group), `<b>Dev Radar</b> · a dev you follow (<code>${G}</code>) just sent ${p.eth} ETH to a fresh wallet <code>${TO}</code>. The radar now watches it for a launch for 72 hours (confidence ${p.conf}%, from this dev's past launches).${record} · <a href="${SCAN}/tx/${p.id}">tx</a>`,
    { inline_keyboard: [[{ text: "Dev card", url: `${SITE}/agent#/devradar/${G}` }, { text: "Fresh wallet", url: `${SCAN}/address/${TO}` }]] }).catch(() => 0);
}
async function tellProven(p) {
  const M = await import("./medon.mjs").catch(() => null);
  if (!M?.tellFollowers) return;
  const G = getAddress(p.group), C = getAddress(p.coin), TO = getAddress(p.to);
  const h = Math.max(0, (p.provenAt - p.at) / 3600_000);
  const ago = h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`;
  const what = p.kind === "topup" ? `the dev you follow (<code>${G}</code>), topped up ${ago} ago, just launched a coin` : p.kind === "cashout" ? `the dev you follow (<code>${G}</code>), which cashed out ${ago} ago, just launched a coin` : `the fresh wallet <code>${TO}</code> that a dev you follow (<code>${G}</code>) funded ${h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} h`} ago just launched a coin`;
  await M.tellFollowers(groupWallets(p.group), `<b>Dev Radar · proven</b> · ${what}: <code>${C}</code>.`,
    { inline_keyboard: [[{ text: "Check the coin", url: `${SITE}/check/${C}` }, { text: "Dev card", url: `${SITE}/agent#/devradar/${G}` }]] }).catch(() => 0);
}

/* ---------------- the radar: known devs funding fresh wallets ---------------- */
const WATCH_WALLETS = Number(process.env.DEVRADAR_WALLETS) || 4;   // launch wallets read per dev group, besides its funder
function watchList() {
  const out = [];
  // the funder plus up to WATCH_WALLETS of its launch wallets, the most recent launcher first. Until 9 Dec 2026 only the
  // funder and the group's oldest other wallet were read: 10 of 35 misses launched from a wallet the radar never read.
  for (const [k, g] of groups()) if (g.coins.length >= 2 && ![...g.wallets].every(isTool)) {
    const lastBy = new Map();
    for (const t of g.coins) { const l = st.launches[t]; lastBy.set(l.dev, Math.max(lastBy.get(l.dev) || 0, l.block)); }
    const ws = [...g.wallets].filter((w) => w !== k).sort((a, b) => (lastBy.get(b) || 0) - (lastBy.get(a) || 0));
    out.push({ key: k, n: g.coins.length, last: Math.max(...lastBy.values()), addrs: [k, ...ws].slice(0, 1 + WATCH_WALLETS) });
  }
  // every repeat dev (a quiet dev is exactly who a top-up call is about), the most active first
  return out.sort((a, b) => b.n - a.n || b.last - a.last).slice(0, Number(process.env.DEVRADAR_WATCH) || 1500);
}
// who sent a transaction (Blockscout, cached): ETH that reached a dev inside a contract call it sent itself (a swap's
// proceeds, a fee claim) is its own money coming back, not a top-up, even when the dev's own list was cut at a page
const parentCache = new Map();
async function parentFrom(hash) {
  if (parentCache.has(hash)) return parentCache.get(hash);
  const key = process.env.BLOCKSCOUT_API_KEY;
  const j = key ? await fetch(`https://api.blockscout.com/4663/api/v2/transactions/${hash}?apikey=${key}`, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
  const f = j?.from?.hash ? lc(j.from.hash) : null;
  if (f) { parentCache.set(hash, f); if (parentCache.size > 5000) parentCache.delete(parentCache.keys().next().value); }
  return f;
}
// Two kinds of call, each graded on its own:
//   · topup: a known dev's wallet receives ETH from another wallet (a transfer, a bridge fill, an exchange withdrawal; not
//     ETH back from its own sale or fee claim) after 12 hours without a launch. Backtest, 7 Dec 2026, the 300 most active
//     Pons devs over 30 days: 555 such top-ups, a launch followed within 6 h after 41% and within 24 h after 50%; at a random
//     moment for the same devs, 3% and 11%. Graded within 24 hours.
//   · fresh: a known dev's wallet sends ETH to a wallet that has never sent a transaction. Graded within 72 hours.
//   · cashout (10 Dec 2026): a known dev's wallet takes ETH back from its own sale or fee claim (internal ETH in a
//     transaction the dev sent; not in the block of its launch, where a launch can refund change) within 48 hours of its
//     latest launch. Most launches the radar missed (32 of 49 on 10 Dec) were paid with exactly this money, which the
//     top-up rule leaves out on purpose. Backtest numbers in CASHOUT_BT. Graded within 24 hours, one open call per dev.
const FRESH_MIN_WEI = 2n * 10n ** 15n;   // 0.002 ETH
const LIVE_MS = 30 * 60_000;
const TOPUP_STALE_MS = 2 * 3600_000;   // a top-up read later than this makes no call   // a call read more than this after its top-up, once the launch has happened, was not a live watch
const TOPUP = { minWei: 5n * 10n ** 15n, idle: Math.round(12 * 3600 * BPS), ttl: 24 * 3600_000, conf: 50 };
const BACKTEST = { at: "2026-12-07", window: "30 days", devs: 300, topups: 555, within6h: 41, within24h: 50, base6h: 3, base24h: 11,
  rule: "ETH of 0.005 or more from another wallet into a Pons dev wallet with 2+ coins, after 12 hours without a launch" };
// Live grading to 9 Dec 2026 hinted that busy devs follow a top-up more often (8 of 17 calls with 5+ coins, 3 of 16 with
// 2–4), and the backtest read only the most active devs. So the backtest now reads occasional devs too and splits top-ups
// by the coins the dev had launched before it (nothing from later); each call takes its own bucket's rate once that
// bucket has 30+ top-ups. First run (9 Dec, 474 devs, 1159 top-ups): busy 41%, occasional 45%, all 44% (was 49–51% from
// the busiest devs only) — the live gap was small-sample noise. Idle time made no difference either (48% vs 49%).
const BUSY_COINS = 5;
// cash-out calls (10 Dec 2026). Backtest run by hand on 10 Dec 2026 over the index (34 days): the 150 busiest repeat devs
// and the 150 occasional devs who launched last, 298 read. 608 cash-outs of 0.05 ETH or more within 48 h of the dev's
// latest launch (one per 6 h of selling): a launch from the same wallet followed within 6 h after 39% and within 24 h
// after 58% (busy devs 60%, occasional 52%). At random moments in the same 48 h after a launch: 12% and 33%. Smaller
// cash-outs (0.01) gave 55%, bigger (0.2) 58%; cash-outs more than 12 h after any launch only 26% (random 9%), so not used.
const CASHOUT = { minWei: 5n * 10n ** 16n, window: Math.round(48 * 3600 * BPS), ttl: 24 * 3600_000 };
const CASHOUT_BT = { at: "2026-12-10", window: "34 days", devs: 298, cashouts: 608, minEth: 0.05, within6h: 39, within24h: 58, base6h: 12, base24h: 33,
  rule: "0.05 ETH or more back from the dev's own sale or fee claim, within 48 hours of its latest launch" };
const GROUP_KINDS = new Set(["topup", "cashout"]);   // calls on a whole dev group: any of its wallets launching fulfils them
const busyKey = (prior) => (prior >= BUSY_COINS ? "busy" : "occasional");
function topupOdds(prior) {
  const B = st.backtest || BACKTEST, s = prior == null ? null : B.byBusy?.[busyKey(prior)];
  return s && s.topups >= 30 ? { within24h: s.within24h, within6h: s.within6h, bucket: busyKey(prior) } : { within24h: B.within24h ?? TOPUP.conf, within6h: B.within6h, bucket: null };
}
// top-up calls made before 7 Dec 2026 06:00 UTC were not checked for the dev's own swap: check them (10 a tick) and drop
// any that was the dev's own money coming back; proven ones too, so the hit rate stays honest
async function recheckTopups() {
  const todo = st.preds.filter((p) => p.kind === "topup" && !p.ok).slice(0, 10);
  for (const p of todo) {
    const pf = await parentFrom(p.id);
    if (!pf) continue;
    if (pf === p.to) { p.void = "the dev's own transaction (a swap or claim)"; } else p.ok = 1;
  }
  if (todo.length) st.preds = st.preds.filter((p) => !p.void);
}
async function radarTick(tickStart = Date.now()) {
  await recheckTopups().catch(() => null);
  const list = watchList();
  if (!list.length) return;
  // the radar gets what the tick has left (at least RADAR_MS, at most 90 s) and reads three groups at a time, resuming at
  // the cursor and wrapping round the list, so every repeat dev is read every few minutes
  const until = Date.now() + Math.max(RADAR_MS, Math.min(90_000, 100_000 - (Date.now() - tickStart)));
  const startAt = (st.watchCursor || 0) % list.length;
  const turn = [...list.slice(startAt), ...list.slice(0, startAt)].slice(0, Math.min(500, list.length));
  let done = 0;
  await pool(turn, RADAR_READERS, async (w) => { await scanGroup(w, until).catch(() => null); done++; }, () => Date.now() > until);
  st.watchCursor = startAt + done;
  const now = Date.now();
  for (const p of st.preds) if (p.status === "open" && now - p.at > (p.ttl || PRED_TTL)) { p.status = "expired"; p.closedAt = now; }
  if (st.preds.length > 8000) st.preds = st.preds.slice(-8000);
}
async function scanGroup(w, until) {
    for (const addr of w.addrs) {
      if (Date.now() > until) return;
      const firstRead = st.watch[addr] == null;   // the first read of a wallet looks 6 hours back: history, not a live watch
      const since = st.watch[addr] || st.lastBlock - Math.round(6 * 3600 * BPS);
      const txs = await bs(`module=account&action=txlist&address=${addr}&startblock=${since + 1}&endblock=${END_BLOCK}&sort=asc&page=1&offset=200`);
      const ints = txs == null ? null : await bs(`module=account&action=txlistinternal&address=${addr}&startblock=${since + 1}&endblock=${END_BLOCK}&sort=asc&page=1&offset=200`);
      if (!txs || !ints) continue;
      const own = new Set(txs.filter((t) => lc(t.from) === addr).map((t) => t.hash));
      let mark = Math.max(txs.length ? Number(txs[txs.length - 1].blockNumber) : 0, ints.length ? Number(ints[ints.length - 1].blockNumber) : 0) || st.lastBlock;
      // top-ups: ETH in from someone else
      const ins = [...txs.filter((t) => lc(t.to) === addr && lc(t.from) !== addr).map((t) => ({ hash: t.hash, from: lc(t.from), value: t.value, block: Number(t.blockNumber), ts: Number(t.timeStamp), err: t.isError })),
        ...ints.filter((t) => lc(t.to) === addr && !own.has(t.transactionHash)).map((t) => ({ hash: t.transactionHash, from: lc(t.from), value: t.value, block: Number(t.blockNumber), ts: Number(t.timeStamp), err: t.isError, internal: true }))]
        .filter((x) => x.err !== "1" && BigInt(x.value || "0") >= TOPUP.minWei).sort((a, b) => a.block - b.block);
      for (const x of ins) {
        if (st.preds.some((p) => p.id === x.hash || (GROUP_KINDS.has(p.kind) && p.status === "open" && p.group === w.key))) continue;
        const coins = (groups().get(w.key)?.coins || []).map((t) => st.launches[t].block).filter((b) => b <= x.block);
        const last = coins.length ? Math.max(...coins) : null;
        if (last != null && x.block - last < TOPUP.idle) continue;
        if (x.internal) { const pf = await parentFrom(x.hash); if (!pf || pf === addr) continue; }
        const p = { id: x.hash, kind: "topup", group: w.key, from: x.from, to: addr, eth: +(Number(BigInt(x.value)) / 1e18).toFixed(5), block: x.block, at: x.ts * 1000,
          idleH: last != null ? +((x.block - last) / BPS / 3600).toFixed(1) : null, prior: coins.length, conf: TOPUP.conf, ttl: TOPUP.ttl, status: "open", ok: 1, seenAt: Date.now() };
        p.conf = topupOdds(p.prior).within24h;
        // a top-up whose launch already happened: on a wallet's first read it is history (the radar was not watching it
        // yet) and makes no call; on a live watch the radar read it too slowly, so it is "late" (neither proven nor
        // expired) and the launch stays a miss
        const done = (groups().get(w.key)?.coins || []).map((t) => [t, st.launches[t]]).filter(([, l]) => l.block >= p.block && l.at - p.at <= p.ttl).sort((a, b) => a[1].block - b[1].block)[0];
        if (done && (firstRead || Date.now() - p.at > LIVE_MS)) continue;              // not a live watch: no call
        // read more than TOPUP_STALE_MS after it happened and still no launch: the best window has passed (median launch
        // ~1.4 h after the top-up), so it is not a fair call either way (8 Dec 2026: 9 of 10 graded top-ups were read late)
        if (!done && Date.now() - p.at > TOPUP_STALE_MS) continue;
        if (done && st.preds.some((q) => q.group === w.key && q.coin === done[0])) continue;   // one call per launch
        st.preds.push(p);
        if (done) { p.status = "late"; p.coin = done[0]; p.provenAt = done[1].at; p.closedAt = Date.now(); continue; }
        if (Date.now() - p.at < NOTIFY_FRESH) notes.push(() => tellCall(p));
      }
      // cash-outs: ETH back from the dev's own sale or fee claim within 48 hours of its latest launch (same live rules as
      // a top-up: history on a first read, late when read after the launch, no call when read hours after the cash-out)
      const back = new Map();
      for (const t of ints) {
        if (lc(t.to) !== addr || !own.has(t.transactionHash) || t.isError === "1") continue;
        const o = back.get(t.transactionHash) || { hash: t.transactionHash, wei: 0n, block: Number(t.blockNumber), ts: Number(t.timeStamp) };
        o.wei += BigInt(t.value || "0");
        back.set(t.transactionHash, o);
      }
      for (const x of [...back.values()].sort((a, b) => a.block - b.block)) {
        if (x.wei < CASHOUT.minWei) continue;
        if (st.preds.some((p) => p.id === x.hash || (GROUP_KINDS.has(p.kind) && p.status === "open" && p.group === w.key))) continue;
        const coins = (groups().get(w.key)?.coins || []).map((t) => st.launches[t].block).filter((b) => b <= x.block);
        const last = coins.length ? Math.max(...coins) : null;
        if (last == null || x.block === last || x.block - last > CASHOUT.window) continue;
        const p = { id: x.hash, kind: "cashout", group: w.key, from: addr, to: addr, eth: +(Number(x.wei) / 1e18).toFixed(5), block: x.block, at: x.ts * 1000,
          sinceH: +((x.block - last) / BPS / 3600).toFixed(1), prior: coins.length, conf: CASHOUT_BT.within24h, ttl: CASHOUT.ttl, status: "open", ok: 1, seenAt: Date.now() };
        const done = (groups().get(w.key)?.coins || []).map((t) => [t, st.launches[t]]).filter(([, l]) => l.block > p.block && l.at - p.at <= p.ttl).sort((a, b) => a[1].block - b[1].block)[0];
        if (done && (firstRead || Date.now() - p.at > LIVE_MS)) continue;
        if (!done && Date.now() - p.at > TOPUP_STALE_MS) continue;
        if (done && st.preds.some((q) => q.group === w.key && q.coin === done[0])) continue;
        st.preds.push(p);
        if (done) { p.status = "late"; p.coin = done[0]; p.provenAt = done[1].at; p.closedAt = Date.now(); continue; }
        if (Date.now() - p.at < NOTIFY_FRESH) notes.push(() => tellCall(p));
      }
      // fresh wallets: ETH out to a wallet that has never sent a transaction
      for (const t of txs) {
        if (Date.now() > until) { mark = Number(t.blockNumber) - 1; break; }
        // dust (under FRESH_MIN_WEI) is not money for a launch: it is how spam and address-poisoning transfers look
        if (lc(t.from) !== addr || t.isError === "1" || BigInt(t.value || "0") < FRESH_MIN_WEI || !t.to) continue;
        const to = lc(t.to);
        if (st.launches[to] || st.preds.some((p) => p.to === to) || st.devs[to]?.fund) continue;
        const n = await nonceOf(to).catch(() => 99);   // cached for a week, so a wallet paid again costs nothing
        if (n > 3) continue;          // not a fresh wallet
        const code = await pr("eth_getCode", [to, "latest"]).catch(() => "0x");
        if (code && code !== "0x") continue;
        const eth = Number(BigInt(t.value)) / 1e18;
        const conf = Math.min(88, 30 + 11 * Math.min(w.n, 5));
        const p = { id: t.hash, kind: "fresh", group: w.key, from: addr, to, eth: +eth.toFixed(5), block: Number(t.blockNumber), at: Number(t.timeStamp) * 1000, conf, ttl: PRED_TTL, status: "open", seenAt: Date.now() };
        st.preds.push(p);
        if (Date.now() - p.at < NOTIFY_FRESH) notes.push(() => tellCall(p));
      }
      st.watch[addr] = Math.max(st.watch[addr] || 0, mark);
    }
}
// a new coin: a prediction it fulfils turns PROVEN; a known dev's launch nobody predicted is counted as unseen
// an open call this launch fulfils: the wallet the call named launched, or (a top-up) any wallet of the same dev group
const fulfils = (token, l) => st.preds.find((x) => x.status === "open" && (x.kind === "cashout" ? l.block > x.block : l.block >= x.block) && l.at - x.at <= (x.ttl || PRED_TTL) && (x.to === l.dev || (GROUP_KINDS.has(x.kind) && x.group === groupOf(l.dev))));
// proven only when the radar had the call before the launch happened on chain; a call it read after (the index runs every
// two minutes) is late: the right signal, but nobody was warned in time
function prove(p, token, l) {
  p.coin = token; p.provenAt = l.at; p.closedAt = Date.now();
  if (p.seenAt && p.seenAt > l.at) {
    // read after the launch: late if the radar read it soon after the top-up, otherwise not a live call at all
    if (p.seenAt - p.at > LIVE_MS || st.preds.some((q) => q !== p && q.group === p.group && q.coin === token)) { p.status = "void"; st.preds = st.preds.filter((q) => q !== p); return; }
    p.status = "late"; return;
  }
  p.status = "proven"; notes.push(() => tellProven(p));
}
// a launch counts as missed only when it opens a burst: the group's first coin after 12 quiet hours (what the top-up call
// is for); the 2nd and 3rd coin of the same burst minutes later are not separate misses
function opensBurst(token, l, k) {
  const before = (groups().get(k)?.coins || []).filter((t) => t !== token).map((t) => st.launches[t].block).filter((b) => b < l.block);
  return !before.length || l.block - Math.max(...before) >= TOPUP.idle;
}
// a miss counts only for a dev the radar was watching: 2+ coins launched BEFORE this one (the watch list's own rule). Until
// 9 Dec 2026 the new coin itself was counted, so a dev's second coin was a "miss" though the radar never watched a
// one-coin dev: 41 of 76 misses were that.
function knownBefore(token, l, k) { return (groups().get(k)?.coins || []).filter((t) => t !== token && st.launches[t].block < l.block).length >= 2; }
// the launches "Caught" is about: a watched dev's first coin after 12 quiet hours, from a wallet other than the dev's hub.
// A miss is counted only for these, so a proven call counts toward Caught only for these too (until 10 Dec 2026 every
// proven call counted: 49 of 84 were launches a miss could never be, and Caught read 61% where like-for-like was 39%)
const inCaught = (token, l, k) => !!l && k !== l.dev && knownBefore(token, l, k) && opensBurst(token, l, k);
function onLaunch(token, l) {
  const p = fulfils(token, l);
  if (p) { prove(p, token, l); queueFund.add(l.dev); if (p.status === "proven") return; }
  // the backfill is history: its deployers are read repeat devs first (workQueues); only live launches queue here
  if (l.block > (st.radarFrom || 0)) { queueFund.add(l.dev); pendingCheck.add(token); }
}
const queueFund = new Set(), pendingCheck = new Set();
async function workQueues() {
  // each tick spends at most WORK_MS here, so it always reaches the radar and saves (a restart keeps what was read)
  const t0 = Date.now(), until = t0 + WORK_MS, late = () => Date.now() > until, fundLate = () => Date.now() > t0 + WORK_MS / 2;
  // funding reads for new deployers, then: a known group's launch that the radar missed
  let n = 0;
  for (const dev of queueFund) { queueFund.delete(dev); await capped(fundDev(dev, { live: true }).catch(() => null)); if (++n >= 12 || fundLate()) break; }
  for (const token of pendingCheck) {
    const l = st.launches[token];
    if (!l || st.devs[l.dev]?.fund === undefined) continue;
    pendingCheck.delete(token);
    // now that the new wallet's funder is known, its group may have an open call the launch fulfils
    const p = fulfils(token, l);
    if (p) { prove(p, token, l); if (p.status === "proven") continue; }
    const k = groupOf(l.dev), g = groups().get(k);
    if (l.block > (st.radarFrom || 0) && g && inCaught(token, l, k)) st.unpredicted.push({ coin: token, group: k, dev: l.dev, at: l.at });
  }
  if (st.unpredicted.length > 2000) st.unpredicted = st.unpredicted.slice(-2000);
  // repeat deployers first, so the report cards fill in where they matter
  const repeat = new Map();
  for (const l of Object.values(st.launches)) repeat.set(l.dev, (repeat.get(l.dev) || 0) + 1);
  const devs = [...repeat.entries()].filter(([d, c]) => c >= 2 && st.devs[d]?.fund === undefined && !slowSet.has(d)).sort((a, b) => b[1] - a[1]).slice(0, 200).map(([d]) => d);
  // contract or person, for every repeat deployer (one Blockscout call each, read once)
  const unknownKind = [...repeat.entries()].filter(([d, c]) => c >= 2 && (st.devs[d]?.contract === undefined || st.devs[d]?.kindV !== KIND_V)).sort((a, b) => b[1] - a[1]).slice(0, 150).map(([d]) => d);
  await pool(unknownKind, READERS, (dev) => capped(kindOf(dev).catch(() => null), 15_000), fundLate);
  await pool(devs, READERS, (dev) => capped(fundDev(dev).catch(() => null)), fundLate);
  // the coins of repeat devs, biggest groups first; a coin under a day old is read again at most once an hour
  // breadth first: the newest 3 coins of every dev (so every card and board row has something to show), then the rest;
  // launch contracts are skipped (they get no track record)
  const needs = (t) => { const x = st.stories[t]; return !x || (x.young && Date.now() - (x.readAt || 0) > 3600_000); };
  const gs = [...groups().values()].filter((x) => x.coins.length >= 2 && ![...x.wallets].every(isTool)).sort((a, b) => b.coins.length - a.coins.length);
  const newest = (g) => [...g.coins].sort((a, b) => st.launches[b].block - st.launches[a].block);
  const due = [];
  for (const g of gs) { for (const t of newest(g).slice(0, 3)) if (needs(t)) due.push(t); if (due.length >= 300) break; }
  if (due.length < 300) for (const g of gs) { for (const t of newest(g).slice(3, 40)) if (needs(t)) due.push(t); if (due.length >= 300) break; }
  await pool(due, READERS, (token) => capped(storyOf(token).catch(() => null)), late);
}
// a deployer that is a real contract (a launch tool, an agent vault) is not one person: it stays out of the boards and the
// radar. An EIP-7702 wallet (a person's address with smart-wallet code: Uniswap Wallet, MetaMask, Alchemy) also shows as a
// contract on Blockscout, but it is a person and is treated as one.
const KIND_V = 2;
// Blockscout's account lists stop at endblock: Robinhood Chain passed block 100,000,000 in Nov 2026, so the end must be far
// above it (until 7 Dec 2026 it was 99,999,999 here, which hid every newer transaction from the radar and the funder reads)
const END_BLOCK = 9_999_999_999;
async function kindOf(dev) {
  const d = st.devs[dev] ||= {};
  if (d.contract !== undefined && d.kindV === KIND_V) return d.contract;
  const key = process.env.BLOCKSCOUT_API_KEY;
  const j = key ? await fetch(`https://api.blockscout.com/4663/api/v2/addresses/${dev}?apikey=${key}`, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
  if (j && typeof j.is_contract === "boolean") {
    d.w7702 = j.proxy_type === "eip7702" || undefined;
    d.contract = j.is_contract && !d.w7702;
    d.tool = d.contract ? (j.implementations?.[0]?.name || j.name || null) : undefined;
    d.kindV = KIND_V;
  }
  return d.contract;
}
const isTool = (dev) => { const d = st.devs[lc(dev)]; return d?.contract === true && d.kindV === KIND_V; };
// The top-up backtest, recomputed once a day in the background so the page never shows stale odds: over the launch index
// (30 days), the 300 most active devs (launch contracts left out), every top-up by the rule above, and how often a launch
// followed within 6 and 24 hours; then the same devs at random idle moments (every 3 hours) as the baseline.
let btRunning = false;
async function backtest() {
  if (btRunning) return;
  btRunning = true;
  try {
    const H = 3600 * BPS, pct = (a, b) => (b ? Math.round((100 * a) / b) : null);
    const byDev = new Map();
    for (const l of Object.values(st.launches)) (byDev.get(l.dev) || byDev.set(l.dev, []).get(l.dev)).push(l.block);
    // every busy dev (5+ coins, at most 300) and the 300 occasional devs (2–4 coins) who launched most recently, so the
    // odds hold for the devs the radar actually calls, not only the busiest
    const all = [...byDev.entries()].filter(([k, b]) => b.length >= 2 && !isTool(k));
    const devs = [...all.filter(([, b]) => b.length >= BUSY_COINS).sort((a, b) => b[1].length - a[1].length).slice(0, 300),
      ...all.filter(([, b]) => b.length < BUSY_COINS).sort((a, b) => Math.max(...b[1]) - Math.max(...a[1])).slice(0, 300)];
    let topups = 0, h6 = 0, h24 = 0, read = 0;
    const leads = [], busy = { busy: { topups: 0, h6: 0, h24: 0, devs: new Set() }, occasional: { topups: 0, h6: 0, h24: 0, devs: new Set() } };
    await pool(devs, READERS, async ([dev, blocks]) => {
      blocks.sort((a, b) => a - b);
      const txs = await bs(`module=account&action=txlist&address=${dev}&startblock=${st.fromBlock}&endblock=${END_BLOCK}&sort=asc&page=1&offset=1000`);
      const ints = txs == null ? null : await bs(`module=account&action=txlistinternal&address=${dev}&startblock=${st.fromBlock}&endblock=${END_BLOCK}&sort=asc&page=1&offset=1000`);
      if (!txs || !ints) return;
      read++;
      const own = new Set(txs.filter((t) => lc(t.from) === dev).map((t) => t.hash));
      const ins = [...txs.filter((t) => lc(t.to) === dev && lc(t.from) !== dev).map((t) => ({ b: Number(t.blockNumber) })),
        ...ints.filter((t) => lc(t.to) === dev && !own.has(t.transactionHash)).map((t) => ({ b: Number(t.blockNumber), hash: t.transactionHash, v: t.value, err: t.isError }))]
        .filter((t) => t.err !== "1" && (t.v == null || BigInt(t.v || "0") >= TOPUP.minWei)).sort((a, b) => a.b - b.b);
      // the plain transfers above still need the size check
      const big = new Set(txs.filter((t) => lc(t.to) === dev && t.isError !== "1" && BigInt(t.value || "0") >= TOPUP.minWei).map((t) => Number(t.blockNumber)));
      for (const x of ins) {
        const b = x.b;
        if (!x.hash && !big.has(b)) continue;
        const prev = blocks.filter((y) => y <= b).pop();
        if (prev != null && b - prev < TOPUP.idle) continue;
        if (st.lastBlock - b < 24 * H) continue;   // too recent to grade
        if (x.hash) { const pf = await parentFrom(x.hash); if (!pf || pf === dev) continue; }
        topups++;
        const bk = busy[busyKey(blocks.filter((y) => y <= b).length)];
        bk.topups++; bk.devs.add(dev);
        const next = blocks.find((x) => x > b);
        if (next != null) { const L = (next - b) / H; if (L <= 6) { h6++; bk.h6++; } if (L <= 24) { h24++; bk.h24++; leads.push(L); } }
      }
    }, () => false);
    let n = 0, b6 = 0, b24 = 0;
    for (const [, bl] of devs) for (let t = st.fromBlock; t < st.lastBlock - 24 * H; t += 3 * H) {
      const prev = bl.filter((x) => x <= t).pop();
      if (prev != null && t - prev < TOPUP.idle) continue;
      n++;
      const next = bl.find((x) => x > t);
      if (next != null) { const L = (next - t) / H; if (L <= 6) b6++; if (L <= 24) b24++; }
    }
    leads.sort((a, b) => a - b);
    if (read >= 100 && topups >= 30) st.backtest = { at: new Date().toISOString().slice(0, 10), ranAt: Date.now(), window: `${BACKFILL_DAYS} days`, devs: read, topups,
      within6h: pct(h6, topups), within24h: pct(h24, topups), base6h: pct(b6, n), base24h: pct(b24, n), medianLeadH: leads.length ? +leads[Math.floor(leads.length / 2)].toFixed(1) : null, rule: BACKTEST.rule,
      byBusy: Object.fromEntries(Object.entries(busy).map(([k, v]) => [k, { topups: v.topups, devs: v.devs.size, within6h: pct(v.h6, v.topups), within24h: pct(v.h24, v.topups) }])), busyCoins: BUSY_COINS };
    else st.backtestTry = Date.now();
    console.log(`[devradar] backtest: ${read} devs read, ${topups} top-ups, launch within 6 h ${pct(h6, topups)}%, 24 h ${pct(h24, topups)}%; random ${pct(b6, n)}% / ${pct(b24, n)}%; busy (${BUSY_COINS}+ coins before) ${busy.busy.topups} (${pct(busy.busy.h24, busy.busy.topups)}% in 24 h), occasional ${busy.occasional.topups} (${pct(busy.occasional.h24, busy.occasional.topups)}%)`);
    await save();
  } catch (e) { console.warn("[devradar] backtest", e.message); st.backtestTry = Date.now(); } finally { btRunning = false; }
}
// run fn over items, `k` at a time, until the list ends or stop() says time is up
const READERS = 3;
// the radar reads five groups at a time: a dev that funds a new wallet and launches ten minutes later is only caught if every
// group comes round in a few minutes (7 Dec 2026: a 6-8 minute turn missed exactly that)
const RADAR_READERS = Number(process.env.DEVRADAR_READERS) || 5;
async function pool(items, k, fn, stop) {
  let i = 0;
  await Promise.all(Array.from({ length: k }, async () => { while (i < items.length && !stop()) await fn(items[i++]); }));
}
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const t = [Date.now()];
    await load();
    await indexLaunches(); t.push(Date.now());
    await save();
    await workQueues(); t.push(Date.now());
    await radarTick(t[0]); t.push(Date.now());
    await save();
    for (const f of notes.splice(0, 20)) await f().catch(() => null);
    notes.length = 0;
    // once a day (and not again within 6 hours of a run that read too little), off the tick's clock
    const lastBt = Math.max(st.backtest?.ranAt || 0, st.backtestTry || 0);
    if (Date.now() - (st.backtest?.ranAt || 0) > 24 * 3600_000 && Date.now() - lastBt > 6 * 3600_000 && Object.keys(st.stories).length > 2000) backtest();
    // one line every 15 ticks (about half an hour), or whenever a tick runs long
    ticks++;
    if (ticks % 15 === 1 || t[3] - t[0] > 150_000) {
      const devs = Object.values(st.devs);
      console.log(`[devradar] tick ${Math.round((t[3] - t[0]) / 1000)} s (index ${Math.round((t[1] - t[0]) / 1000)}, reads ${Math.round((t[2] - t[1]) / 1000)}, radar ${Math.round((t[3] - t[2]) / 1000)}): ${Object.keys(st.launches).length} launches, ${devs.filter((d) => d.fund !== undefined).length} funders read, ${Object.keys(st.stories).length} stories, ${st.preds.filter((p) => p.status === "open").length} open calls; avg read: funder ${stats.fund[0] ? Math.round(stats.fund[1] / stats.fund[0]) : "–"} ms × ${stats.fund[0]}, story ${stats.story[0] ? Math.round(stats.story[1] / stats.story[0]) : "–"} ms × ${stats.story[0]}, ${stats.slow} sent to the archive search`);
      stats.fund = [0, 0]; stats.story = [0, 0]; stats.slow = 0;
    }
  } catch (e) { console.warn("[devradar]", e.message); } finally { busy = false; }
}

function accuracy() {
  const one = (ps) => {
    const proven = ps.filter((p) => p.status === "proven").length, expired = ps.filter((p) => p.status === "expired").length, open = ps.filter((p) => p.status === "open").length;
    const late = ps.filter((p) => p.status === "late").length;   // right signal, read after the launch: in neither rate
    return { proven, expired, open, late, hitRate: proven + expired ? Math.round((100 * proven) / (proven + expired)) : null };
  };
  const all = one(st.preds), unseen = st.unpredicted.length;
  const caughtProven = st.preds.filter((p) => p.status === "proven" && inCaught(p.coin, st.launches[p.coin], p.group)).length;
  return { ...all, unseen, caughtProven, caught: caughtProven + unseen ? Math.round((100 * caughtProven) / (caughtProven + unseen)) : null,
    topup: one(st.preds.filter((p) => p.kind === "topup")), fresh: one(st.preds.filter((p) => p.kind === "fresh")), cashout: one(st.preds.filter((p) => p.kind === "cashout")),
    // top-up calls the radar read within LIVE_MS of the top-up, apart from the ones it read late in its first day
    // (before every dev was watched, 7 Dec 2026): the late reads had already gone hours without a launch
    topupLive: one(st.preds.filter((p) => p.kind === "topup" && p.seenAt && p.seenAt - p.at <= LIVE_MS)),
    topupLate: one(st.preds.filter((p) => p.kind === "topup" && !(p.seenAt && p.seenAt - p.at <= LIVE_MS))) };
}
const pubPred = (p) => ({ ...p, from: getAddress(p.from), to: getAddress(p.to), group: getAddress(p.group), coin: p.coin ? getAddress(p.coin) : null });

export async function register(r, ctx) {
  store = ctx.store;
  const { HttpError } = await import("./api.mjs");
  r.get("/api/devradar", async () => {
    await load();
    const gmap = groups(), gs = [...gmap.values()].filter((g) => g.coins.length >= 2);
    const all = (await Promise.all(gs.map((g) => card(g.key, { deep: false, gmap })))).filter(Boolean);
    const cards = all.filter((c) => c.score != null);
    const byScore = cards.filter((c) => c.counts.read >= 2);
    // each call carries its dev's track record (owner, 8 Dec 2026): who will launch is half the story; what that dev did
    // with its last coins is the other half (most callers here sell their buy within the hour)
    const rec = new Map(all.map((c) => [lc(c.key), { label: c.label, score: c.score, coins: c.counts.total, read: c.counts.read, soldEarly: c.counts.dumped + c.counts.sold, grads: c.counts.grads, alive: c.counts.alive }]));
    const withRec = (p) => ({ ...pubPred(p), dev: rec.get(lc(p.group)) || null });
    return {
      updatedAt: st.updatedAt, indexed: { launches: Object.keys(st.launches).length, devs: Object.keys(st.devs).length, repeatDevs: gs.length, fromBlock: st.fromBlock, lastBlock: st.lastBlock, days: BACKFILL_DAYS },
      accuracy: accuracy(), backtest: st.backtest || BACKTEST, backtestCashout: CASHOUT_BT,
      predictions: st.preds.filter((p) => p.status === "open").slice(-40).reverse().map(withRec),
      proven: st.preds.filter((p) => p.status === "proven").slice(-20).reverse().map(withRec),
      expired: st.preds.filter((p) => p.status === "expired").slice(-10).reverse().map(withRec),
      builders: byScore.filter((c) => c.label === "builder").sort((a, b) => b.score - a.score || b.counts.grads - a.counts.grads || b.counts.alive - a.counts.alive).slice(0, 15).map(slim),
      dumpers: byScore.filter((c) => c.score <= 40).sort((a, b) => a.score - b.score || b.counts.dumped - a.counts.dumped).slice(0, 15).map(slim),
      note: "Proven: launches, the wallets that funded them and what each dev did with its coins, read from Robinhood Chain. Calls: a known dev's wallet topped up from another wallet after 12 h without a launch (graded within 24 h), a known dev taking ETH back from its own sale or fee claim within 48 h of its last launch (graded within 24 h), or a known dev funding a fresh wallet (graded within 72 h). Reads only, not advice.",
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
      // unread is not "no launch" (Polites, 22 Dec 2026): a dev with a record must never look like a newcomer while blind
      const ls = await T.launchesOf(a).catch(() => { throw new HttpError(503, "This address's Pons launches could not be read right now (Robinhood Chain did not answer). Nothing was judged, so this is not a clean result. Try again in a minute."); });
      for (const l of ls) { const k = lc(l.token); st.launches[k] ||= { dev: lc(l.dev), block: l.block, tx: l.tx, v3: !!l.v3, at: atOf(l.block) }; }
      if (ls.length) { st.devs[a] ||= {}; key = a; }
    }
    if (!key) return { found: false, address: getAddress(a), note: "No Pons launch found for this address in the radar's window." };
    if (st.devs[key] && st.devs[key].fund === undefined) await capped(fundDev(key, { live: true }).catch(() => null));
    const c = await card(groupOf(key), { deep: true });
    save();
    return { found: !!c, ...c };
  }, { weight: 3, perMin: 20 });
  if (process.env.DEVRADAR === "0") return;
  setTimeout(() => tick(), 45_000).unref?.();
  setInterval(() => tick(), TICK).unref?.();
}
const slim = (c) => ({ key: c.key, label: c.label, score: c.score, counts: c.counts, wallets: c.wallets.length, lastAt: c.lastAt, top: c.coins.slice(0, 3).map((x) => ({ token: x.token, symbol: x.symbol, status: x.status, graduated: x.graduated })) });
export const _test = { load, groups, card, accuracy, fastStory, radarTick, backtest, setStore: (s) => { store = s; }, state: () => st };
