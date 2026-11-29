// Exit Promise, pilot (Xivor's "Aegis" idea, owner approved the small pilot on 28 Nov 2026; Styx Promise, level two):
// if Troya Gate passed a coin, you bought it through Troya, and within 7 days Troya's own re-test cannot sell it, you get
// your buy back up to $10 per wallet per coin, from a 0.1 ETH pilot fund held by the team Safe. Price drops are not
// covered. Each payout is a Gate miss and is listed as one.
// Buys that count (from the pilot's start): Agent Wallet buys (the app, Telegram, X; not the Arena) that the server
// executed with a Gate pass (data/journal.jsonl), and Swap page buys on Robinhood Chain booked by POST /api/swap/sent
// (the calldata Troya built, sent by that wallet), with the Gate passing the coin when the buy is booked.
// Never covered: team, admin, Arena and test wallets (as stakebonus), the coin's deployer and the wallets tied to its dev.
// The re-test: every 6 hours while a covered buy is younger than 7 days, the Gate runs a simulated buy and test sell
// (the Two Fates re-test). Two failed sells at least 3 hours apart, with no passing sell in between, open a claim for each
// covered wallet (one per wallet per coin).
// Paying: nothing here sends money. A claim is proposed to the team Safe's queue by the server proposer (an ETH transfer
// to the buyer); two of the three owners confirm and one executes. The owner is told on Telegram. The fund cap counts
// every proposed and paid claim.
//   GET /api/exitpromise   rules, fund, what is covered and watched, every claim with its evidence
import { getAddress } from "ethers";
import { readFile } from "node:fs/promises";

const FILE = "exit-promise.json";
export const SINCE = Date.UTC(2026, 10, 28, 4, 0);        // the pilot covers buys from 28 Nov 2026 04:00 UTC
export const FUND_CAP_ETH = 0.1;
export const PER_CLAIM_USD = 10;
const WINDOW = 7 * 86400e3;
const RETEST_EVERY = 6 * 3600e3;
const CONFIRM_GAP = 3 * 3600e3;
const GRACE = 12 * 3600e3;   // a coin whose first failed sell fell inside a buy's 7 days is still re-tested this long after them
const TICK_MS = 10 * 60_000;
const RETEST_ETH = "0.001";
export const RULES = "Exit Promise (pilot): if Troya Gate passed a coin, you bought it through Troya (the Swap page on Robinhood Chain, your Agent Wallet, or a trade in Telegram or on X), and within 7 days Troya's own re-test cannot sell it, you get your buy back, up to $10 per wallet per coin, while the 0.1 ETH pilot fund lasts. Price drops are not covered: only a coin that cannot be sold. The re-test runs every 6 hours; two failed sells at least 3 hours apart open a claim. Team wallets, the coin's deployer, wallets tied to its dev and the launch ring (wallets the creator exempted from the launch tax, as Ring Radar reads them) are not covered. The payout is an ETH transfer from the team Safe, confirmed by two of its three owners, and each one is listed as a Gate miss. The fund is ETH held by the team Safe 0xbF418C9e3a56acae5Bf5AeA7905Ea127763D7Fbb. The pilot can be changed or ended with 48 hours' notice on troya.codes/safety and in the Telegram group; a buy made before a change keeps the rules it was made under for its 7 days, and claims already open are still paid from the fund.";

let store = null, busy = false;
let state = { buys: {}, coins: {}, claims: [], journalAt: SINCE, at: 0 };
const lc = (a) => String(a || "").toLowerCase();
const isAddr = (a) => /^0x[0-9a-f]{40}$/.test(lc(a));
const short = (a) => (a ? `${String(a).slice(0, 6)}…${String(a).slice(-4)}` : "–");
const save = () => store.writeJson(FILE, { ...state, claims: state.claims.slice(-500) }).catch((e) => console.warn("[exitpromise] save", e.message));
const native = (t) => !t || /^(eth|native|0x0{40})$/i.test(String(t)) || lc(t) === "0x0bd7d308f8e1639fab988df18a8011f41eacad73";

/** a Swap page buy booked by POST /api/swap/sent (stakebonus.recordWebSwap): covered if the Gate passes the coin now */
export async function noteWebBuy({ address, t, hash, usd, tokenIn, tokenOut, eth }) {
  if (!store || t < SINCE || !isAddr(address) || !native(tokenIn) || !isAddr(tokenOut)) return null;
  const key = `web:${lc(hash)}`;
  if (state.buys[key]) return state.buys[key];
  const pass = await gatePasses(tokenOut);
  state.buys[key] = { wallet: lc(address), token: lc(tokenOut), at: t, eth: Number(eth) || null, usd: Number(usd) || 0, source: "swap page", hash: lc(hash), covered: pass === true, why: pass === true ? null : pass === false ? "the Gate did not pass this coin when the buy was booked" : "the Gate could not be read when the buy was booked" };
  await save();
  return state.buys[key];
}

async function gatePasses(token) {
  const { gateCheck } = await import("./robinhood.mjs");
  const g = await Promise.race([gateCheck({ tokenIn: "ETH", tokenOut: getAddress(lc(token)), amountIn: "0.01", slippageBps: 100 }), new Promise((r) => setTimeout(() => r(null), 45_000))]).catch(() => null);
  return g ? !!g.pass : null;
}

/** Agent Wallet buys the server executed with a Gate pass, since the last read of the journal */
async function readJournal() {
  let text = "";
  try { text = await readFile(store.path("journal.jsonl"), "utf8"); } catch { return; }
  let last = state.journalAt;
  for (const line of text.split("\n")) {
    if (!line.includes('"agent-wallet.swap"') || !line.includes('"executed"')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const t = Number(e.t) || 0;
    if (t <= state.journalAt || t < SINCE) continue;
    last = Math.max(last, t);
    const p = e.data?.params || {}, res = e.data?.result || {};
    if (String(e.source || "") === "arena" || /^reported/.test(String(e.source || ""))) continue;
    if (!native(p.tokenIn) || !isAddr(p.tokenOut)) continue;                         // buys only: ETH into a coin
    const steps = Array.isArray(res.steps) ? res.steps : res.hash ? [res] : [];
    const lastStep = steps[steps.length - 1];
    if (!lastStep || lastStep.status !== "confirmed") continue;
    const key = `aw:${e.id}`;
    if (state.buys[key]) continue;
    const eth = Number(p.amountIn) || 0;
    const ethUsd = await (await import("./market.mjs")).getEthUsd().catch(() => null);
    state.buys[key] = { wallet: lc(e.address), token: lc(p.tokenOut), at: t, eth, usd: ethUsd ? eth * ethUsd : null, source: e.source === "telegram" ? "Telegram" : e.source === "x" ? "X" : "Agent Wallet", hash: lastStep.hash || null,
      covered: e.data?.gate?.pass === true, why: e.data?.gate?.pass === true ? null : "the Gate did not pass this coin at the buy" };
  }
  state.journalAt = last;
}

/** wallets never covered: team, admin, Arena and test wallets, the deployer, the dev's linked wallets */
async function excludedFor(token, wallet) {
  const sb = await import("./stakebonus.mjs").catch(() => null);
  const team = sb?.excluded ? await Promise.resolve(sb.excluded()).catch(() => new Set()) : new Set();
  if (new Set([...team].map(lc)).has(lc(wallet))) return "a team, admin, Arena or test wallet";
  const R = await import("./robinhood.mjs");
  const ps = await R.ponsState(getAddress(lc(token))).catch(() => null);
  if (ps && (lc(ps.deployer) === lc(wallet) || lc(ps.creatorFeeRecipient) === lc(wallet))) return "the coin's deployer";
  const D = await import("./devlinks.mjs").catch(() => null);
  const side = D?.devSideOf?.(token);
  const linked = side?.linked ? [...side.linked].map(lc) : [];
  if (linked.includes(lc(wallet))) return "a wallet tied to the coin's dev";
  // the launch ring (Xivor70, 28 Nov 2026): wallets the creator exempted from the Pons launch tax, as Ring Radar reads them
  const RR = await import("./ringradar.mjs").catch(() => null);
  const ring = RR?.ringCheck ? await Promise.race([RR.ringCheck(getAddress(lc(token))).catch(() => null), new Promise((r) => setTimeout(() => r(null), 20_000))]) : null;
  if ((ring?.exemptions?.wallets || []).map(lc).includes(lc(wallet))) return "a wallet the coin's creator exempted from the launch tax (Ring Radar's launch ring)";
  return null;
}

/** the re-test, the Two Fates way: false when the test sell, the simulation or the route fails; true when the sell passes */
async function sellable(token) {
  const { gateCheck } = await import("./robinhood.mjs");
  const g = await Promise.race([gateCheck({ tokenIn: "ETH", tokenOut: getAddress(lc(token)), amountIn: RETEST_ETH, slippageBps: 100 }), new Promise((r) => setTimeout(() => r(null), 45_000))]).catch(() => null);
  const ch = Array.isArray(g?.checks) ? g.checks : [];
  const failed = ch.filter((x) => ["sell", "sim", "route"].includes(x.key) && x.status === "fail");
  if (failed.length) return { ok: false, detail: failed.map((x) => `${x.name || x.key}: ${x.detail || "failed"}`).join("; ").slice(0, 300) };
  // only a sell that went through counts as sellable; "warn" means the test sell could not run (an RPC error, no route back),
  // which says nothing either way (Xivor, 29 Nov 2026: one RPC error used to wipe a two-fail streak)
  if (ch.some((x) => x.key === "sell" && x.status === "pass")) return { ok: true, detail: null };
  const w = ch.find((x) => x.key === "sell" && x.status === "warn");
  return { ok: null, detail: w ? `the test sell could not run: ${String(w.detail || "").slice(0, 160)}` : "the Gate could not finish" };
}

/* ---------- the sell as the buyer (Xivor's idea, 29 Nov 2026) ----------
 * The re-test sells from a throwaway wallet, so a block aimed at certain wallets (a blacklist, a per-wallet sell lock) passes
 * it. Each covered buyer's own coins are therefore also tried: a transfer of 10% of what the wallet holds, simulated from the
 * buyer's address (10% so a max-transaction limit is not read as a block). If the throwaway sells but the buyer's transfer
 * reverts twice, at least 3 hours apart, a claim opens as "needs review" and the owner is told: a wallet block is real money
 * and the owner decides; nothing is paid on its own. */
const TRANSFER_TO = "0x000000000000000000000000000000000000dEaD";
export async function buyerBlocked(token, wallet, { rpc = null } = {}) {
  const call = rpc || (async (method, params) => (await import("./robinhood.mjs")).rpc("robinhood", method, params, { timeoutMs: 12_000 }));
  const w = lc(wallet).slice(2).padStart(64, "0");
  const bal = await call("eth_call", [{ to: token, data: "0x70a08231" + w }, "latest"]).then((r) => (r && r !== "0x" ? BigInt(r) : 0n)).catch(() => null);
  if (bal == null) return { known: false };
  if (bal === 0n) return { known: false, empty: true };          // nothing held any more: nothing to try
  const amt = bal / 10n > 0n ? bal / 10n : bal;
  const data = "0xa9059cbb" + TRANSFER_TO.slice(2).toLowerCase().padStart(64, "0") + amt.toString(16).padStart(64, "0");
  try {
    const r = await call("eth_call", [{ from: lc(wallet), to: token, data }, "latest"]);
    // a transfer that returns false (some tokens do not revert) is a block as well
    if (typeof r === "string" && r.length >= 66 && BigInt(r.slice(0, 66)) === 0n) return { known: true, blocked: true, detail: "the transfer returned false" };
    return { known: true, blocked: false };
  } catch (e) {
    const msg = String(e?.message || e);
    if (/timeout|timed out|network|fetch failed|ECONN|429|rate/i.test(msg)) return { known: false };
    return { known: true, blocked: true, detail: `the transfer reverts: ${msg.slice(0, 140)}` };
  }
}
/** two wallet-block reads at least 3 hours apart, with no clean read in between → those reads, else null */
export function confirmedBlocks(reads) {
  const known = (reads || []).filter((x) => x.blocked != null);
  const lastClean = Math.max(0, ...known.filter((x) => x.blocked === false).map((x) => x.at));
  const bad = known.filter((x) => x.blocked === true && x.at > lastClean);
  return bad.length >= 2 && bad[bad.length - 1].at - bad[0].at >= CONFIRM_GAP ? bad : null;
}
async function checkBuyers(token, now) {
  const c = state.coins[token];
  c.buyers ||= {};
  const wallets = [...new Set(Object.values(state.buys).filter((b) => b.token === token && b.covered && now - b.at <= WINDOW + GRACE).map((b) => b.wallet))].slice(0, 12);
  for (const w of wallets) {
    if (state.claims.some((x) => x.token === token && x.wallet === w)) continue;
    const r = await buyerBlocked(token, w).catch(() => ({ known: false }));
    if (!r.known) continue;
    const reads = [...(c.buyers[w] || []), { at: now, blocked: r.blocked, detail: r.detail || null }].slice(-8);
    c.buyers[w] = reads;
    const bad = confirmedBlocks(reads);
    if (!bad) continue;
    const b = Object.values(state.buys).filter((x) => x.token === token && x.wallet === w && x.covered).sort((p, q) => q.at - p.at)[0];
    if (!b || bad[0].at - b.at > WINDOW) continue;
    const why = await excludedFor(token, w);
    const claim = { id: `${token.slice(2, 10)}-${w.slice(2, 10)}`, at: now, wallet: w, token, buyAt: b.at, buyEth: b.eth, buyUsd: b.usd, source: b.source, buyHash: b.hash,
      refundUsd: null, refundEth: null, evidence: bad.map((x) => ({ at: x.at, detail: `Troya's throwaway wallet could sell, but this buyer's own coins could not move (${x.detail || "blocked"})` })),
      status: why ? "not covered" : "needs review", why: why || "a block aimed at this wallet: the owner reviews it before any refund" };
    state.claims.push(claim);
    console.log(`[exitpromise] wallet block ${claim.id}: ${short(w)} on ${short(token)} · ${claim.status}`);
    if (!why) {
      const { tellOwner } = await import("./infrawatch.mjs").catch(() => ({}));
      await tellOwner?.(`<b>Exit Promise: a wallet block to review</b>
The Gate's throwaway wallet can still sell ${short(token)}, but the covered buyer ${short(w)} could not move their own coins at two re-tests 3 hours or more apart. Nothing is paid on its own: decide on troya.codes/safety#exit-promise (claim ${claim.id}).`).catch(() => {});
    }
  }
}

/** the re-tests that confirm a coin cannot be sold: two failed sells at least 3 hours apart, no passing sell in between */
export function confirmedFails(checks) {
  const known = (checks || []).filter((x) => x.ok !== null);
  const lastPass = Math.max(0, ...known.filter((x) => x.ok === true).map((x) => x.at));
  const fails = known.filter((x) => x.ok === false && x.at > lastPass);
  return fails.length >= 2 && fails[fails.length - 1].at - fails[0].at >= CONFIRM_GAP ? fails : null;
}

/** used = proposed + paid, in ETH */
const usedEth = () => state.claims.filter((c) => c.status === "proposed" || c.status === "paid").reduce((s, c) => s + (Number(c.refundEth) || 0), 0);

async function openClaims(token, evidence) {
  const now = Date.now();
  const ethUsd = await (await import("./market.mjs")).getEthUsd().catch(() => null);
  const seen = new Set(state.claims.filter((c) => c.token === token).map((c) => c.wallet));
  // covered when the first failed sell fell inside the buy's 7 days (the confirming one may come after), and the buy came
  // before the coin was confirmed unsellable
  const firstFail = Number(evidence?.[0]?.at) || now, lastFail = Number(evidence?.[evidence.length - 1]?.at) || now;
  for (const b of Object.values(state.buys)) {
    if (b.token !== token || !b.covered || firstFail - b.at > WINDOW || b.at > lastFail || seen.has(b.wallet)) continue;
    seen.add(b.wallet);
    const why = await excludedFor(token, b.wallet);
    const refundUsd = Math.min(PER_CLAIM_USD, Number(b.usd) || (b.eth && ethUsd ? b.eth * ethUsd : 0));
    const refundEth = ethUsd ? Math.floor((refundUsd / ethUsd) * 1e6) / 1e6 : null;
    const c = { id: `${token.slice(2, 10)}-${b.wallet.slice(2, 10)}`, at: now, wallet: b.wallet, token, buyAt: b.at, buyEth: b.eth, buyUsd: b.usd, source: b.source, buyHash: b.hash,
      refundUsd: Math.round(refundUsd * 100) / 100, refundEth, evidence, status: why ? "not covered" : "queued", why: why || null };
    state.claims.push(c);
    console.log(`[exitpromise] claim ${c.id}: ${short(c.wallet)} on ${short(token)} · ${c.status}${why ? ` (${why})` : ` · $${c.refundUsd}`}`);
  }
}

async function proposePayouts() {
  const S = await import("./safeprop.mjs");
  const { rpc } = await import("./robinhood.mjs");
  const bal = Number(BigInt(await rpc("robinhood", "eth_getBalance", [S.SAFE, "latest"]).catch(() => "0x0"))) / 1e18;
  const told = [];
  for (const c of state.claims.filter((x) => x.status === "queued")) {
    if (!(c.refundEth > 0)) { c.status = "needs review"; c.why = "no ETH price to size the refund"; continue; }
    if (usedEth() + c.refundEth > FUND_CAP_ETH + 1e-9) { c.status = "fund used up"; continue; }
    const pending = state.claims.filter((x) => x.status === "proposed").reduce((s, x) => s + x.refundEth, 0);
    if (bal < pending + c.refundEth) { c.why = `waiting for the fund: the Safe holds ${bal.toFixed(4)} ETH`; continue; }
    try {
      const p = await S.proposeSafeTx({ to: c.wallet, value: BigInt(Math.round(c.refundEth * 1e18)).toString(), data: "0x", origin: `Exit Promise refund ${c.id}` });
      Object.assign(c, { status: "proposed", safeNonce: p.nonce, safeTxHash: p.safeTxHash, proposedAt: Date.now(), why: null });
      told.push(c);
    } catch (e) { c.why = `could not be proposed yet: ${e.message}`.slice(0, 200); }
  }
  if (told.length) {
    const { tellOwner } = await import("./infrawatch.mjs").catch(() => ({}));
    await tellOwner?.(`<b>Exit Promise: ${told.length} refund${told.length === 1 ? "" : "s"} in the Safe queue</b>\nA coin the Gate passed could not be sold at Troya's re-test. Confirm in the Safe app (2 of 3) and execute:\n${told.map((c) => `• nonce ${c.safeNonce}: ${c.refundEth} ETH ($${c.refundUsd}) to ${short(c.wallet)} · coin ${short(c.token)} · ${c.evidence?.[c.evidence.length - 1]?.detail || ""}`).join("\n")}`).catch(() => {});
  }
}

async function trackPaid() {
  const S = await import("./safeprop.mjs");
  for (const c of state.claims.filter((x) => x.status === "proposed" && x.safeTxHash)) {
    const st = await S.safeTxStatus(c.safeTxHash).catch(() => null);
    if (st?.executed && st.successful !== false) Object.assign(c, { status: "paid", paidAt: Date.now(), txHash: st.txHash });
    else if (st?.executed && st.successful === false) Object.assign(c, { status: "queued", why: "the Safe transaction failed; it will be proposed again" });
  }
}

async function tick() {
  if (busy || !store) return;
  busy = true;
  try {
    await readJournal();
    const now = Date.now();
    // a coin is re-tested while a covered buy is inside its 7 days, and up to 12 hours past them when a sell already failed
    // inside them (Xivor, 29 Nov 2026: a coin that died after about day 6.5 could never get its confirming second fail)
    const failedInside = (t, b) => (state.coins[t]?.checks || []).some((x) => x.ok === false && x.at >= b.at && x.at - b.at <= WINDOW);
    const tokens = new Set(Object.values(state.buys).filter((b) => b.covered && (now - b.at <= WINDOW || (now - b.at <= WINDOW + GRACE && failedInside(b.token, b)))).map((b) => b.token));
    for (const t of tokens) {
      const c = state.coins[t] || (state.coins[t] = { checks: [] });
      // after a failed sell the confirming read comes 3 hours later, the shortest gap a claim accepts
      const last = (c.checks || []).filter((x) => x.ok !== null).slice(-1)[0];
      if (now - (c.lastAt || 0) < (last?.ok === false ? CONFIRM_GAP : RETEST_EVERY)) continue;
      const r = await sellable(t);
      c.lastAt = now;
      c.checks = [...c.checks, { at: now, ok: r.ok, detail: r.detail }].slice(-12);
      const fails = confirmedFails(c.checks);
      if (fails) await openClaims(t, fails.map((x) => ({ at: x.at, detail: x.detail })));
      // the throwaway sold: try each covered buyer's own coins too (a block aimed at certain wallets)
      else if (r.ok === true) await checkBuyers(t, now).catch((e) => console.warn("[exitpromise] buyers", e.message));
    }
    await proposePayouts();
    await trackPaid();
    state.at = now;
    await save();
  } catch (e) { console.warn("[exitpromise]", e.message); } finally { busy = false; }
}

export async function view() {
  const S = await import("./safeprop.mjs");
  const { rpc } = await import("./robinhood.mjs");
  const bal = Number(BigInt(await rpc("robinhood", "eth_getBalance", [S.SAFE, "latest"]).catch(() => "0x0"))) / 1e18;
  const now = Date.now();
  const covered = Object.values(state.buys).filter((b) => b.covered);
  return {
    name: "Exit Promise (pilot)", rules: RULES, since: SINCE, fund: { holder: S.SAFE, holderIs: "the team Safe (2 of 3)", balanceEth: Math.round(bal * 1e6) / 1e6, capEth: FUND_CAP_ETH, usedEth: Math.round(usedEth() * 1e6) / 1e6, perClaimUsd: PER_CLAIM_USD },
    covered: { buys: covered.length, wallets: new Set(covered.map((b) => b.wallet)).size, open: covered.filter((b) => now - b.at <= WINDOW).length },
    watching: Object.entries(state.coins).filter(([t]) => covered.some((b) => b.token === t && now - b.at <= WINDOW)).map(([t, c]) => ({ token: getAddress(t), lastAt: c.lastAt || null, last: c.checks?.[c.checks.length - 1] || null })),
    claims: state.claims.slice(-50).reverse().map((c) => ({ id: c.id, at: c.at, wallet: short(c.wallet), token: getAddress(c.token), refundUsd: c.refundUsd, refundEth: c.refundEth, status: c.status, why: c.why, evidence: c.evidence, safeNonce: c.safeNonce ?? null, txHash: c.txHash || null })),
    paidCount: state.claims.filter((c) => c.status === "paid").length,
    updatedAt: state.at || null,
  };
}

export async function register(r, ctx) {
  store = ctx.store;
  state = await store.readJson(FILE, state).catch(() => state);
  for (const k of ["buys", "coins"]) if (!state[k] || typeof state[k] !== "object") state[k] = {};
  if (!Array.isArray(state.claims)) state.claims = [];
  if (!state.journalAt) state.journalAt = SINCE;
  r.get("/api/exitpromise", () => view(), { weight: 1, perMin: 60 });
  if (process.env.EXIT_PROMISE === "0") return;
  setTimeout(() => tick().catch(() => {}), 60_000).unref?.();
  setInterval(() => tick().catch(() => {}), TICK_MS).unref?.();
}

export const _test = { confirmedBlocks, buyerBlocked, confirmedFails, setStore: (s) => { store = s; }, setState: (s) => { state = s; }, getState: () => state, openClaims, usedEth, readJournal };
