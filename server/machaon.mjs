// F102 Machaon, the golden hour (idea: Xivor70, an endodontist: "my job begins after the damage is done"). In the Iliad,
// when Pandarus' arrow breaks the truce and wounds Menelaus, Agamemnon calls Machaon at once: he draws the arrow, cleans the
// wound and lays on the remedies Chiron taught his father. Every other Troya tool stands before the signature; Machaon is for
// the hour after the arrow lands, in the order someone in a panic needs it:
//   1. Diagnosis: how the coins left. For every coin that left the wallet in the window, the transaction that moved it:
//      · taken by someone else with a permission the wallet gave earlier (an on-chain approval, cited by its transaction);
//      · taken with an off-chain signature (a Permit or Permit2 message, no approval transaction on chain);
//      · sent by transactions the wallet itself signed, several coins swept to one plain wallet within a short time: the
//        pattern of a leaked key or seed phrase (a sweeper);
//      · sent by one transaction the wallet signed, with nothing coming back: a transfer the owner may have been tricked into.
//      A trade is not a wound: an outflow with coins or ETH coming back to the wallet in the same transaction is skipped.
//   2. What is still open: the live approvals and Permit2 allowances (Suitors), so the next arrow can be stopped (Philoetius).
//   3. The sealed file: the whole report sealed by Troya Seal (signed, hash-chained, anchored on Robinhood Chain daily), to
//      hand to an exchange or the police; the file carries the receipt so anyone can verify it was not edited.
//   4. The attackers' addresses go to Trident: a transaction or signature towards an address named in Machaon reports is
//      warned about; it is blocked only when two or more wallets' reports name it as the one that MOVED their coins
//      (a recipient can be chosen by whoever signs, so a recipient alone never blocks).
// Reading is read only: nothing to connect, no seed phrase ever asked, no recovery promised. Sealing needs one free signature
// from the drained wallet itself (Xivor70's security notes, 4 Dec 2026), so nobody can seal a stranger's wallet or feed
// Trident addresses from wallets they do not own.
//   GET  /api/machaon/:wallet?days=7    the diagnosis
//   POST /api/machaon/seal/challenge    { wallet, chainId } → the message to sign (free, sends nothing)
//   POST /api/machaon/seal              { wallet, days, message, signature, notMine } → the report with its Seal receipt
//   GET  /api/machaon                   how many reports and reported addresses
import { getAddress, isAddress, id as keccakId } from "ethers";
import { HttpError } from "./api.mjs";

const REPORTS = "machaon-reports.json";      // { addresses: { addr: { wallets: [walletHash], moved: [walletHash], first, last } }, reports: n }
const APPROVAL = keccakId("Approval(address,address,uint256)");
const P2_PERMIT = keccakId("Permit(address,address,address,uint160,uint48,uint48)");
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const V3_FACTORY = "0x1f7d7550b1b028f7571e69a784071f0205fd2efa";   // Uniswap v3 on Robinhood Chain: a pool's factory()
const ZERO = "0x0000000000000000000000000000000000000000", DEAD = "0x000000000000000000000000000000000000dead";
const SWEEP_MS = 3 * 3600_000;               // several coins to one wallet within three hours reads as a sweep
const MAX_TX = 60;                            // transactions read in full per report
const lc = (a) => String(a || "").toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const num = (v) => (typeof v === "string" && /^0x/i.test(v) ? parseInt(v, 16) : Number(v)) || 0;
const word = (h) => { try { return BigInt(h && h !== "0x" ? h : "0x0"); } catch { return 0n; } };
const topicOf = (a) => "0x" + lc(a).slice(2).padStart(64, "0");
let store = null;
const memo = new Map();

/* ---------- Blockscout PRO (the indexed history: transfers, transactions, logs) ---------- */
let bsNext = 0;
async function bs(path) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const url = key ? `https://api.blockscout.com/4663/api/v2${path}` : `https://robinhoodchain.blockscout.com/api/v2${path}`;
  const wait = Math.max(0, bsNext - Date.now()); bsNext = Date.now() + wait + 120;
  if (wait) await new Promise((ok) => setTimeout(ok, wait));
  // Blockscout answers 429 when the shared key is busy (its credits ran out, Dec 2026): wait and ask again before failing
  for (let t = 0; ; t++) {
    const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}`, accept: "application/json" } : { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (r.status === 429 && t < 3) { await new Promise((ok) => setTimeout(ok, 700 * (t + 1) + Math.random() * 400)); continue; }
    if (r.status === 404 || r.status === 422) return null;
    if (!r.ok) throw new Error(`Blockscout ${r.status}`);
    return r.json();
  }
}
async function bsPages(path, { pages = 3, until = 0 } = {}) {
  const out = []; let q = "";
  for (let i = 0; i < pages; i++) {
    const j = await bs(path + (q ? (path.includes("?") ? "&" : "?") + q : ""));
    const items = j?.items || [];
    out.push(...items);
    const last = items[items.length - 1];
    if (!j?.next_page_params || !items.length || (until && last?.timestamp && Date.parse(last.timestamp) < until)) break;
    q = new URLSearchParams(Object.entries(j.next_page_params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString();
  }
  return out;
}
// the whole-chain log search (Etherscan style): every Approval or Permit2 Permit the wallet ever gave
async function logsBy(topic0, owner) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const base = key ? "https://api.blockscout.com/4663/api" : "https://robinhoodchain.blockscout.com/api";
  const q = new URLSearchParams({ module: "logs", action: "getLogs", fromBlock: "0", toBlock: "latest", topic0, topic1: topicOf(owner), topic0_1_opr: "and", page: "1", offset: "1000" });
  let r = null;
  for (let t = 0; t < 4 && !Array.isArray(r?.result); t++) {
    if (t) await new Promise((ok) => setTimeout(ok, 800 * t + Math.random() * 400));
    r = await fetch(`${base}?${q}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null);
  }
  // an unread search is an error, never "no permissions" (Xivor70, 21 Dec 2026: a busy explorer named the wrong cause)
  if (!Array.isArray(r?.result)) throw new Error("permission history unread: " + String(r?.error || r?.message || "no answer").slice(0, 80));
  return r.result;
}
async function isPlainWallet(a) {
  const { rpc } = await import("./robinhood.mjs");
  const c = await rpc("robinhood", "eth_getCode", [a, "latest"], { timeoutMs: 8000 }).catch(() => null);
  return c == null ? null : c === "0x" || c === "0x0";
}
async function knownMap() {
  const { ADDR } = await import("./robinhood.mjs");
  const K = new Map(Object.entries(ADDR).map(([k, v]) => [lc(v), k]));
  for (const [a, n] of [["0x6131b5fae19ea4f9d964eac0408e4408b66337b5", "KyberSwap router"], ["0x204faca1764b154221e35c0d20abb3c525710498", "Uniswap router"],
    ["0xe33e9e479df8802cb0866d5d05258bec4cf62948", "Pons launch-and-buy"], [PERMIT2, "Permit2"], ["0xca11bde05977b3631167028862be2a173976ca11", "Multicall3"]]) K.set(a, n);
  return K;
}
const amountOf = (t) => {
  const dec = Number(t?.total?.decimals ?? t?.token?.decimals ?? 18);
  const raw = String(t?.total?.value ?? "0");
  const v = Number(raw) / 10 ** (Number.isFinite(dec) ? dec : 18);
  const rate = Number(t?.token?.exchange_rate || 0);
  return { amount: v, usd: rate > 0 ? v * rate : null };
};

/** The diagnosis for one wallet over the last `days` days. */
export async function diagnose(wallet, { days = 7 } = {}) {
  if (!isAddress(String(wallet || ""))) throw new HttpError(400, "Paste the wallet that lost coins (0x + 40 hex characters). Nothing to connect, nothing to sign.");
  const w = lc(wallet);
  const d = Math.min(30, Math.max(1, Math.round(Number(days) || 7)));
  const key = `${w}:${d}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < 3 * 60_000) return hit.v;
  const since = Date.now() - d * 86400_000;
  // Xivor70, 21 Dec 2026: every read here used to fall back to "nothing", so a busy explorer (429) turned a drained wallet into
  // "No wound found" or named the wrong cause. An unread history now ends the diagnosis with a plain 503 instead of a verdict.
  const must = (p) => p.catch((e) => { if (e instanceof HttpError) throw e; throw new HttpError(503, "This wallet's history could not be read right now (the explorer data source is busy). No verdict was reached, so this is not a clean result. Try again in a minute."); });

  // every coin and every ETH payment that left the wallet in the window
  const [outTok, outTx] = await Promise.all([
    must(bsPages(`/addresses/${w}/token-transfers?type=ERC-20,ERC-721,ERC-1155&filter=from`, { pages: 4, until: since })),
    must(bsPages(`/addresses/${w}/transactions?filter=from`, { pages: 3, until: since })),
  ]);
  const legs = [];
  for (const t of outTok) {
    if (!t?.timestamp || Date.parse(t.timestamp) < since) continue;
    const to = lc(t.to?.hash);
    if (!to || to === w) continue;
    const a = amountOf(t);
    legs.push({ tx: lc(t.transaction_hash || t.tx_hash), at: Date.parse(t.timestamp), kind: "token", token: lc(t.token?.address_hash || t.token?.address), symbol: t.token?.symbol || null, to, amount: a.amount, usd: a.usd, block: num(t.block_number ?? t.block) || null });
  }
  for (const t of outTx) {
    if (!t?.timestamp || Date.parse(t.timestamp) < since || t.status === "error") continue;
    const v = Number(t.value || 0) / 1e18, to = lc(t.to?.hash);
    if (v > 0 && to && to !== w) legs.push({ tx: lc(t.hash), at: Date.parse(t.timestamp), kind: "eth", token: null, symbol: "ETH", to, amount: v, usd: t.exchange_rate ? v * Number(t.exchange_rate) : null, block: num(t.block_number ?? t.block) || null });
  }
  const txs = [...new Set(legs.map((l) => l.tx))].slice(0, MAX_TX);

  // each transaction in full: who sent it, and whether anything came back to the wallet in it (a trade is not a wound)
  const full = new Map();
  let k = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (k < txs.length) {
      const h = txs[k++];
      const j = await must(bs(`/transactions/${h}`));
      if (!j) continue;
      const backs = (j.token_transfers || []).filter((x) => lc(x.to?.hash) === w && lc(x.from?.hash) !== w).map((x) => {
        const a = amountOf(x);
        return { from: lc(x.from?.hash), usd: a.usd };
      });
      full.set(h, { from: lc(j.from?.hash), to: lc(j.to?.hash), method: j.method || j.decoded_input?.method_call || null, backs, ethBack: 0, rate: Number(j.exchange_rate || 0) || 0 });
    }
  }));
  // ETH that came back inside the same transaction (a sale paid in ETH) shows as an internal transfer to the wallet
  const ins = await must(bsPages(`/addresses/${w}/internal-transactions?filter=to`, { pages: 2, until: since }));
  for (const it of ins) { const h = lc(it.transaction_hash); if (full.has(h) && Number(it.value || 0) > 0) full.get(h).ethBack += Number(it.value) / 1e18; }

  const K = await knownMap();
  const [approvals, permits] = await Promise.all([must(logsBy(APPROVAL, w)), must(logsBy(P2_PERMIT, w))]);
  // every permission the wallet's coins ever carried: the coin, the spender, the transaction, whether it allowed more than zero
  const when = (l) => ({ block: num(l.blockNumber), at: num(l.timeStamp) * 1000 });
  const grants = [];
  for (const l of approvals) if ((l.topics || []).length >= 3) grants.push({ kind: "approval", token: lc(l.address), spender: lc("0x" + String(l.topics[2]).slice(26)), tx: lc(l.transactionHash), positive: l.topics.length >= 4 || word(l.data) > 0n, ...when(l) });
  for (const l of permits) if ((l.topics || []).length >= 4 && lc(l.address) === PERMIT2) grants.push({ kind: "permit2", token: lc("0x" + String(l.topics[2]).slice(26)), spender: lc("0x" + String(l.topics[3]).slice(26)), tx: lc(l.transactionHash), positive: true, ...when(l) });
  const txFrom = new Map();
  const senderOf = async (h) => { if (!txFrom.has(h)) txFrom.set(h, lc((await must(bs(`/transactions/${h}`)))?.from?.hash) || null); return txFrom.get(h); };

  // the wounds: outflows with nothing coming back
  // a trade is not a wound, but "something came back" alone can hide a theft: a drainer can send a worthless token back in
  // the same transaction (Xivor70's security mail, 4 Dec). So a return counts only when it is worth something next to what
  // left (priced: ETH, or a token with a price), or, on a transaction the wallet sent itself, when the wallet called a
  // router or pool Troya knows or the coins came back from one (a Uniswap v3 pool, the v4 PoolManager, Pons)
  const poolMemo = new Map();
  const isPool = async (a) => {
    if (K.has(a)) return true;
    if (!poolMemo.has(a)) {
      const { rpc } = await import("./robinhood.mjs");
      const f = await rpc("robinhood", "eth_call", [{ to: a, data: "0xc45a0155" }, "latest"], { timeoutMs: 8000 }).catch(() => null);   // factory()
      poolMemo.set(a, typeof f === "string" && f.length >= 66 && lc("0x" + f.slice(-40)) === V3_FACTORY);
    }
    return poolMemo.get(a);
  };
  const outUsdOf = new Map();
  for (const l of legs) outUsdOf.set(l.tx, (outUsdOf.get(l.tx) || 0) + (l.usd || 0));
  const tradeMemo = new Map();
  const isTrade = async (h, t) => {
    if (tradeMemo.has(h)) return tradeMemo.get(h);
    const priced = t.backs.reduce((s2, b) => s2 + (b.usd || 0), 0) + t.ethBack * (t.rate || 0);
    const out = outUsdOf.get(h) || 0;
    let yes = priced >= Math.max(1, (t.from === w ? 0.1 : 0.5) * out);
    if (!yes && t.from === w && (t.backs.length || t.ethBack > 0)) {
      yes = (t.to && K.has(t.to)) || (await Promise.all(t.backs.map((b) => isPool(b.from)))).some(Boolean);
    }
    tradeMemo.set(h, yes);
    return yes;
  };
  const wounds = [];
  for (const l of legs) {
    const t = full.get(l.tx);
    if (!t) continue;
    if ((t.backs.length || t.ethBack > 0) && (await isTrade(l.tx, t))) continue;   // a trade, a sale, a liquidity move with a real return
    if (l.to === DEAD || l.to === ZERO) continue;                 // a burn the wallet chose
    if (K.has(l.to) && t.from === w) continue;                    // paid into a contract Troya knows, by the wallet itself
    wounds.push({ ...l, sender: t.from, txTo: t.to, method: t.method });
  }

  // a look-alike trap is not a loss: a scam token emits a "transfer" from the wallet to an address that resembles one the
  // wallet really pays, so the owner copies the wrong address next time (address poisoning). Its tell: someone else sent the
  // transaction, the token's name hides odd characters, or the wallet never received that token at all
  const neverHeld = new Map();
  const heldBefore = async (token) => {
    if (!neverHeld.has(token)) {
      const j = await must(bs(`/addresses/${w}/token-transfers?filter=to&token=${token}`));
      neverHeld.set(token, j ? !(j.items || []).length : false);
    }
    return !neverHeld.get(token);
  };
  for (const x of wounds) {
    if (x.kind !== "token" || x.sender === w) continue;
    const odd = /[^\x20-\x7E]/.test(String(x.symbol || ""));
    if (odd || !(await heldBefore(x.token))) x.how = "poison";
  }

  // how each one left
  const plain = new Map();
  // Xivor70, 22 Dec 2026: with the explorer up but the node down, isPlainWallet() answered null and a key sweep was titled
  // "Sent by a transaction you signed". An unread node now ends the diagnosis like an unread explorer
  const isPlain = async (a) => {
    if (!plain.has(a)) {
      const v = await isPlainWallet(a);
      if (v === null) throw new HttpError(503, "This wallet's history was read, but the chain could not be asked what the receiving address is, so no verdict was reached. This is not a clean result. Try again in a minute.");
      plain.set(a, v);
    }
    return plain.get(a);
  };
  const byRecipient = new Map();
  for (const x of wounds) if (x.sender === w) { const s = byRecipient.get(x.to) || []; s.push(x); byRecipient.set(x.to, s); }
  // the wallet's own history with an address (Xivor70: moving your own coins to a new wallet or an exchange is not a
  // sweep): only payments the wallet itself made, more than a day before, above dust (0.0005 ETH, or a priced coin worth $1).
  // A payment TO the wallet never counts (an attacker can send dust a day ahead), and since a leaked key can stage a payment
  // too, the words stay neutral and the question to the owner stays in front of the verdict
  let ties = null;
  const tieOf = async (a, firstAt) => {
    if (!ties) {
      const [oT, oX] = await Promise.all([
        must(bsPages(`/addresses/${w}/token-transfers?type=ERC-20&filter=from`, { pages: 6 })), must(bsPages(`/addresses/${w}/transactions?filter=from`, { pages: 4 })),
      ]);
      ties = new Map();
      const keep = (to, at) => { if (to && to !== w && Number.isFinite(at)) ties.set(to, Math.min(ties.get(to) ?? Infinity, at)); };
      for (const t of oT) { const u = amountOf(t).usd; if (u != null && u >= 1) keep(lc(t.to?.hash), Date.parse(t.timestamp)); }
      for (const t of oX) if (t.status !== "error" && Number(t.value || 0) / 1e18 >= 0.0005) keep(lc(t.to?.hash), Date.parse(t.timestamp));
    }
    const at = ties.get(a) ?? Infinity;
    return at < firstAt - 86400_000 ? { kind: "paid", at: new Date(at).toISOString() } : null;
  };
  for (const x of wounds) {
    if (x.how === "poison") continue;
    if (x.sender !== w) {
      // taken by someone else: the spender is whoever called transferFrom (the transaction's target or its sender). The
      // permission must be for the same coin, given before the loss (not in the taking transaction itself, where many
      // tokens re-emit Approval), for more than zero (Xivor70)
      const who = [x.txTo, x.sender].filter(Boolean);
      const before = (g) => g.tx !== x.tx && (x.block && g.block ? g.block <= x.block : !g.at || g.at <= x.at);
      const pick = (kind) => grants.filter((g) => g.kind === kind && g.positive && g.token === x.token && who.includes(g.spender) && before(g)).sort((a, b) => b.block - a.block || b.at - a.at)[0];
      const ap = x.kind === "token" ? pick("approval") : null;
      const p2 = !ap && x.kind === "token" ? pick("permit2") : null;
      if (ap) {
        // an Approval the wallet did not send itself is a Permit signature someone else submitted (Xivor70)
        const by = await senderOf(ap.tx);
        if (!by || by === w) { x.how = "approval"; x.permission = { spender: ap.spender, tx: ap.tx }; }
        else { x.how = "signature"; x.permission = { spender: ap.spender, tx: ap.tx, kind: "permit", submittedBy: by }; }
      } else if (p2) { x.how = "permit2"; x.permission = { spender: p2.spender, tx: p2.tx, kind: "permit2" }; }
      else { x.how = "signature"; x.permission = { spender: x.txTo && x.txTo !== x.token ? x.txTo : x.sender, tx: null }; }   // a direct call on the coin: its sender moved it, not the coin
    } else {
      const same = byRecipient.get(x.to) || [];
      const assets = new Set(same.map((s) => s.token || "eth"));
      const first = Math.min(...same.map((s) => s.at));
      const span = Math.max(...same.map((s) => s.at)) - first;
      x.how = assets.size >= 2 && span <= SWEEP_MS && (await isPlain(x.to)) ? "key" : "sent";
      if (x.how === "key") { const tie = await tieOf(x.to, first); if (tie) { x.how = "sent"; x.tie = tie; } }
    }
  }

  // one verdict, the worst first: a leaked key needs a new wallet; a permission needs a revoke; a signed send needs care
  const real = wounds.filter((x) => x.how !== "poison");
  const has = (h) => real.some((x) => x.how === h);
  const verdict = !real.length ? "none" : has("key") ? "key" : has("approval") ? "approval" : has("permit2") || has("signature") ? "signature" : "sent";
  const VERDICT = {
    // Xivor70's wording notes (4 Dec): a plain healthy verdict, and no "longer window" step once the longest is read
    none: d >= 30 ? "No loss pattern found in the last 30 days, the longest window Machaon reads." : `No loss pattern found in the last ${d} day${d === 1 ? "" : "s"}. If the loss is older, read a longer window (up to 30 days).`,
    // look-alike traps alone are named in the timeline below, with their own warning
    key: "First: did you make these transfers yourself? If they went to your own new wallet or to an exchange, nothing was stolen. If not: the coins were moved by transactions signed with this wallet's own key, several coins swept to one plain wallet in a short time. That is the pattern of a leaked private key or seed phrase. Treat the wallet as lost: move what is left to a brand-new wallet made on a clean device, and never type the old seed phrase anywhere.",
    approval: "The coins were taken by a contract or wallet that this wallet had approved earlier. Revoke that approval now (and any other open one) so it cannot take more; the key itself was not used.",
    signature: "The coins were taken with a signed message, not an approval this wallet sent: a Permit or Permit2 signature given on a site, which someone else then submitted on chain. Revoke the open allowances now, and do not sign messages on that site again.",
    sent: "The coins were sent by a transaction this wallet signed, with nothing coming back. If you meant to send them, nothing is wrong. If you never signed it yourself, treat the key as leaked: a sweeper that takes a single coin looks exactly like this, so move what is left to a brand-new wallet made on a clean device. If you signed it on a site that tricked you, check the transaction below.",
  };
  const NEXT = {
    none: [...(d >= 30 ? [] : ["Read a longer window if the loss is older."]), "Check what can still move your coins below, and revoke what you do not use."],
    key: ["Make a new wallet on a clean device; do not import the old seed phrase into it.", "Move what is left from the old wallet to the new one, the most valuable first; the sweeper may be watching, so be quick.", "Revoke the open approvals below as you go.", "Seal this report and hand it to the exchange where the coins went and to the police."],
    approval: ["Revoke the approval named below, then every other open allowance you do not use.", "Seal this report and hand it to the exchange where the coins went and to the police.", "Your key was not used, so the wallet can stay in use once the permissions are closed."],
    signature: ["Revoke the open allowances below, Permit2 ones included.", "Do not sign messages on the site you signed on.", "Seal this report and hand it to the exchange where the coins went and to the police."],
    sent: ["Look at the transaction below: if you meant it, nothing is wrong.", "If you never signed it, treat the key as leaked: make a new wallet on a clean device and move what is left, the most valuable first.", "If you signed it on a site that tricked you, revoke the open allowances below and stop using that site.", "Seal this report and hand it to the exchange where the coins went and to the police."],
  };

  // the addresses that hold what was taken: plain wallets that received coins, and spenders that moved them
  const attackers = new Map();
  const note = (a, role, x) => {
    if (!a || a === w || K.has(a)) return;
    const r = attackers.get(a) || { address: getAddress(a), roles: new Set(), coins: 0, usd: 0, first: x.at, last: x.at };
    r.roles.add(role); r.coins++; r.usd += x.usd || 0; r.first = Math.min(r.first, x.at); r.last = Math.max(r.last, x.at);
    attackers.set(a, r);
  };
  for (const x of wounds) {
    if (x.how === "key" || x.how === "approval" || x.how === "permit2" || x.how === "signature") note(x.to, "received the coins", x);
    if (x.how !== "key" && x.how !== "sent" && x.how !== "poison" && x.permission?.spender) note(x.permission.spender, "moved the coins", x);
    if (x.permission?.submittedBy && x.permission.submittedBy !== x.permission.spender) note(x.permission.submittedBy, "submitted the signed permit", x);
    if (x.how === "poison") { note(x.to, "look-alike address planted by a fake transfer", { ...x, usd: 0 }); note(x.sender, "sent the fake look-alike transfer", { ...x, usd: 0 }); }
  }

  // what can still move coins today
  const { suitors } = await import("./suitors.mjs");
  const open = await suitors(getAddress(w)).catch(() => null);

  const usdLost = real.reduce((s, x) => s + (x.usd || 0), 0);
  const traps = wounds.filter((x) => x.how === "poison").length;
  const v = {
    wallet: getAddress(w), chain: "Robinhood Chain", days: d, readAt: new Date().toISOString(),
    verdict, summary: VERDICT[verdict], next: NEXT[verdict],
    ask: verdict === "key" || verdict === "sent" ? "Did you make these transfers yourself, on purpose?" : null,
    lost: { coins: real.length, usd: usdLost ? Math.round(usdLost * 100) / 100 : null },
    traps: traps ? { count: traps, text: "Look-alike traps: a fake token showed a transfer from this wallet to an address that resembles one you really pay. Nothing was taken by it, but never copy an address from your history: check every character, or use Scar on troya.codes/suitors." } : null,
    timeline: wounds.sort((a, b) => a.at - b.at).map((x) => ({
      at: new Date(x.at).toISOString(), tx: x.tx, how: x.how, coin: x.how === "poison" ? String(x.symbol || "").replace(/[^\x20-\x7E]/g, "?") : x.symbol, token: x.token ? getAddress(x.token) : null, amount: x.amount, usd: x.usd != null ? Math.round(x.usd * 100) / 100 : null,
      to: getAddress(x.to), sentBy: x.sender ? getAddress(x.sender) : null,
      permission: x.permission ? { spender: getAddress(x.permission.spender), tx: x.permission.tx, kind: x.permission.kind || null, submittedBy: x.permission.submittedBy ? getAddress(x.permission.submittedBy) : null } : null,
      tie: x.tie ? { kind: x.tie.kind, since: x.tie.at, text: `This address has history with the wallet: the wallet paid it before (${x.tie.at.slice(0, 10)}). That fits a move of your own, but a leaked key can stage it too, so answer the question below.` } : null,
    })),
    attackers: [...attackers.values()].map((r) => ({ ...r, roles: [...r.roles], usd: r.usd ? Math.round(r.usd * 100) / 100 : null, first: new Date(r.first).toISOString(), last: new Date(r.last).toISOString() })),
    stillOpen: open ? { live: open.live, danger: open.danger, warn: open.warn, approvals: open.approvals.slice(0, 40) } : null,
    scanned: { transfersOut: outTok.length, transactionsOut: outTx.length, transactionsRead: full.size },
    care: "Troya never asks for a seed phrase or a private key, and nobody can reverse a Robinhood Chain transaction. Anyone who messages you offering to get the coins back is the second arrow: a scam.",
  };
  memo.set(key, { at: Date.now(), v });
  if (memo.size > 200) memo.delete(memo.keys().next().value);
  return v;
}

/* ---------- reported addresses (read by Trident) ---------- */
let reported = null, reportedAt = 0;
async function reportedMap() {
  if (reported && Date.now() - reportedAt < 60_000) return reported;
  const d = store ? await store.readJson(REPORTS, { addresses: {} }) : { addresses: {} };
  reported = new Map(Object.entries(d.addresses || {}).map(([a, r]) => [lc(a), r]));
  victimsMemo = d.victims || {};
  reportedAt = Date.now();
  return reported;
}
// Xivor70's security mails (4 Dec 2026): a signature proves who owns a wallet, not that the loss is real, and one person
// can own two wallets. So a report feeds Trident only with a priced loss of MIN_WARN_USD; an address is blocked only when
// the team has reviewed it AND at least two INDEPENDENT drained wallets name it as the one that moved their coins
// (different first funders, each wallet at least MIN_AGE_DAYS old, each loss at least MIN_BLOCK_USD); everything else is a
// warning. An address the team cleared is never flagged, and a named address can answer with a signed reply (as on Themis).
const MIN_WARN_USD = 5, MIN_BLOCK_USD = 25, MIN_AGE_DAYS = 7;
const independentMovers = (r, victims) => {
  const funders = new Set();
  for (const wh of r.moved || []) {
    const v = victims[wh];
    if (v && v.funder && (v.ageDays ?? 0) >= MIN_AGE_DAYS && (v.lossUsd ?? 0) >= MIN_BLOCK_USD) funders.add(v.funder);
  }
  return funders.size;
};
let victimsMemo = {};
/** Trident's question: is this address named in Machaon reports, by how many wallets, and may it be blocked? */
export async function flagged(address) {
  if (!isAddress(String(address || ""))) return null;
  const r = (await reportedMap()).get(lc(address));
  if (!r || r.cleared) return null;
  const n = (r.wallets || []).length, m = (r.moved || []).length, ind = independentMovers(r, victimsMemo);
  return { wallets: n, moved: m, independentMovers: ind, reviewed: !!r.reviewed, level: r.reviewed && ind >= 2 ? "block" : "warn", first: r.first, last: r.last, reply: r.reply || null };
}

// the drained wallet's first funding: who sent it its first coins and when (the Etherscan-style list, oldest first)
export async function firstFunding(w) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const base = key ? "https://api.blockscout.com/4663/api" : "https://robinhoodchain.blockscout.com/api";
  const one = async (action) => {
    const q = new URLSearchParams({ module: "account", action, address: w, sort: "asc", page: "1", offset: "5" });
    const j = await fetch(`${base}?${q}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15_000) }).then((x) => x.json()).catch(() => null);
    return (Array.isArray(j?.result) ? j.result : []).filter((t) => lc(t.to) === lc(w) && lc(t.from) !== lc(w)).map((t) => ({ from: lc(t.from), at: Number(t.timeStamp) * 1000 }));
  };
  const all = (await Promise.all(["txlist", "txlistinternal", "tokentx"].map(one))).flat().filter((x) => x.at > 0).sort((a, b) => a.at - b.at);
  return all[0] || null;
}
// an address with a public tag (an exchange, a bridge, a router) is never listed (Xivor70)
export async function publicTag(a) {
  const j = await bs(`/addresses/${a}`).catch(() => null);
  if (!j) return null;
  const tags = [...(j.metadata?.tags || []).map((t) => `${t.name || ""} ${t.slug || ""} ${t.tagType || ""}`), ...(j.public_tags || []).map((t) => t.display_name || t.label || ""), j.name || ""].join(" | ");
  if (/phish|hack|scam|exploit|drain/i.test(tags)) return null;
  return /exchange|bridge|binance|coinbase|okx|bybit|kraken|kucoin|gate\.io|mexc|bitget|router|aggregator|pool|vault|multicall|permit|safe|wallet factory|deployer/i.test(tags) ? tags.slice(0, 120) : null;
}

/** The sealed file: the report, sealed by Troya Seal; its attackers go to Trident. */
const SEAL_TEXT = "Seal the Machaon report for this wallet. This signature only proves you own the wallet that lost coins. It sends nothing and costs no gas.";
async function sealReport(body = {}) {
  if (!isAddress(String(body.wallet || ""))) throw new HttpError(400, "Paste the wallet that lost coins first.");
  const v = await diagnose(body.wallet, { days: body.days });
  if (v.verdict === "none") throw new HttpError(400, "No loss pattern found in that window, so there is nothing to seal.");
  if (v.ask && body.notMine !== true) throw new HttpError(400, "Answer the question first: did you make these transfers yourself? If you did, nothing was stolen and there is nothing to seal.");
  // only the wallet's owner seals its report (and so feeds Trident): one free signature, checked like a sign-in
  const { consumeChallenge } = await import("./auth.mjs");
  await consumeChallenge(body.wallet, "machaon-seal", body.message, body.signature);
  const { seal } = await import("./seal.mjs");
  const file = { kind: "Troya Machaon report", version: 1, ...v };
  const receipt = await seal("machaon", v.wallet, file, `Machaon: ${v.verdict}, ${v.lost.coins} coin(s) out of ${short(v.wallet)}`);
  // only a priced loss worth MIN_WARN_USD feeds Trident; the sealed file is valid either way
  const lossUsd = v.lost.usd || 0;
  const skipped = [];
  if (store && v.attackers.length && lossUsd >= MIN_WARN_USD) {
    const { keccak256, toUtf8Bytes } = await import("ethers");
    const hash = (x) => keccak256(toUtf8Bytes(lc(x))).slice(0, 18);
    const wh = hash(v.wallet);   // the victim is kept as a short hash, not the address
    const ff = await firstFunding(v.wallet).catch(() => null);
    const meta = { funder: ff ? hash(ff.from) : null, ageDays: ff ? Math.floor((Date.now() - ff.at) / 86400_000) : null, lossUsd: Math.round(lossUsd * 100) / 100, at: new Date().toISOString() };
    const named = [];
    for (const a of v.attackers) { const tag = await publicTag(lc(a.address)); if (tag) skipped.push({ address: a.address, tag }); else named.push(a); }
    await store.update(REPORTS, { addresses: {}, victims: {}, reports: 0 }, (d) => {
      d.addresses ||= {}; d.victims ||= {};
      d.victims[wh] = meta;
      for (const a of named) {
        const r = d.addresses[lc(a.address)] || { wallets: [], moved: [], first: a.first, last: a.last };
        if (!r.wallets.includes(wh)) r.wallets.push(wh);
        r.moved ||= [];
        if (a.roles.includes("moved the coins") && !r.moved.includes(wh)) r.moved.push(wh);
        r.first = r.first < a.first ? r.first : a.first; r.last = r.last > a.last ? r.last : a.last;
        d.addresses[lc(a.address)] = r;
      }
      d.reports = (d.reports || 0) + 1;
      return d;
    });
    reported = null;
  }
  const trident = lossUsd >= MIN_WARN_USD
    ? `The addresses that received or moved the coins now carry a warning in Trident${skipped.length ? ` (left out, they carry a public tag: ${skipped.map((x) => short(x.address)).join(", ")})` : ""}. Nothing is blocked before the team has reviewed it.`
    : `The report is sealed. Its addresses do not go to Trident, because the priced loss is under $${MIN_WARN_USD}.`;
  return { file, receipt, verify: receipt?.hash ? `https://troya.codes/api/seal/r/${receipt.hash}` : null, trident };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/machaon", async () => {
    const d = await store.readJson(REPORTS, { addresses: {}, reports: 0 });
    return { reports: d.reports || 0, reportedAddresses: Object.keys(d.addresses || {}).length };
  }, { weight: 1 });
  r.get("/api/machaon/:wallet", ({ params, query }) => diagnose(params.wallet, { days: query?.days }), { weight: 5, perMin: 8 });
  r.post("/api/machaon/seal/challenge", async ({ req, body }) => {
    const { makeChallenge } = await import("./auth.mjs");
    return { message: makeChallenge(req, (body || {}).wallet, "machaon-seal", SEAL_TEXT, (body || {}).chainId) };
  }, { weight: 1, perMin: 10 });
  r.post("/api/machaon/seal", ({ body }) => sealReport(body || {}), { weight: 6, perMin: 4 });
  // a named address: its status, and its owner's signed right of reply (one reply, up to 280 characters, replaceable)
  r.get("/api/machaon/named/:address", async ({ params }) => {
    if (!isAddress(String(params.address || ""))) throw new HttpError(400, "Paste an address (0x + 40 hex characters).");
    const f = await flagged(params.address);
    return f ? { named: true, address: getAddress(params.address), ...f } : { named: false, address: getAddress(params.address) };
  }, { weight: 1, perMin: 30 });
  r.post("/api/machaon/reply/challenge", async ({ req, body }) => {
    const { makeChallenge } = await import("./auth.mjs");
    if (!(await flagged((body || {}).address))) throw new HttpError(404, "This address is not named in any Machaon report.");
    return { message: makeChallenge(req, body.address, "machaon-reply", "Answer for this address in Troya Machaon. This signature only proves you own the address. It sends nothing and costs no gas.", body.chainId) };
  }, { weight: 1, perMin: 10 });
  r.post("/api/machaon/reply", async ({ body = {} }) => {
    const text = String(body.text || "").replace(/\s+/g, " ").trim();
    if (text.length < 3 || text.length > 280) throw new HttpError(400, "The reply is 3 to 280 characters.");
    if (!(await flagged(body.address))) throw new HttpError(404, "This address is not named in any Machaon report.");
    const { consumeChallenge } = await import("./auth.mjs");
    await consumeChallenge(body.address, "machaon-reply", body.message, body.signature);
    await store.update(REPORTS, { addresses: {}, victims: {}, reports: 0 }, (d) => {
      const r = d.addresses?.[lc(body.address)];
      if (r) r.reply = { text, at: new Date().toISOString() };
      return d;
    });
    reported = null;
    return { ok: true, reply: text };
  }, { weight: 2, perMin: 4 });
}
