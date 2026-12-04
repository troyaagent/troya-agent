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
//      warned about (one wallet's report) or blocked (two or more wallets).
// Read only: nothing to connect, nothing signed, no seed phrase ever asked, no recovery promised.
//   GET  /api/machaon/:wallet?days=7    the diagnosis
//   POST /api/machaon/seal              { wallet, days }  → the report with its Seal receipt (and the addresses go to Trident)
//   GET  /api/machaon                   how many reports and reported addresses
import { getAddress, isAddress, id as keccakId } from "ethers";
import { HttpError } from "./api.mjs";

const REPORTS = "machaon-reports.json";      // { addresses: { addr: { wallets: [walletHash], first, last, labels } }, reports: n }
const APPROVAL = keccakId("Approval(address,address,uint256)");
const P2_PERMIT = keccakId("Permit(address,address,address,uint160,uint48,uint48)");
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const ZERO = "0x0000000000000000000000000000000000000000", DEAD = "0x000000000000000000000000000000000000dead";
const SWEEP_MS = 3 * 3600_000;               // several coins to one wallet within three hours reads as a sweep
const MAX_TX = 60;                            // transactions read in full per report
const lc = (a) => String(a || "").toLowerCase();
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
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
  const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}`, accept: "application/json" } : { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (r.status === 404 || r.status === 422) return null;
  if (!r.ok) throw new Error(`Blockscout ${r.status}`);
  return r.json();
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
  const r = await fetch(`${base}?${q}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null);
  return Array.isArray(r?.result) ? r.result : [];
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
    ["0xe33e9e479df8802cb0866d5d05258bec4cf62948", "Pons launch-and-buy"], [PERMIT2, "Permit2"]]) K.set(a, n);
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

  // every coin and every ETH payment that left the wallet in the window
  const [outTok, outTx] = await Promise.all([
    bsPages(`/addresses/${w}/token-transfers?type=ERC-20,ERC-721,ERC-1155&filter=from`, { pages: 4, until: since }).catch(() => []),
    bsPages(`/addresses/${w}/transactions?filter=from`, { pages: 3, until: since }).catch(() => []),
  ]);
  const legs = [];
  for (const t of outTok) {
    if (!t?.timestamp || Date.parse(t.timestamp) < since) continue;
    const to = lc(t.to?.hash);
    if (!to || to === w) continue;
    const a = amountOf(t);
    legs.push({ tx: lc(t.transaction_hash || t.tx_hash), at: Date.parse(t.timestamp), kind: "token", token: lc(t.token?.address_hash || t.token?.address), symbol: t.token?.symbol || null, to, amount: a.amount, usd: a.usd });
  }
  for (const t of outTx) {
    if (!t?.timestamp || Date.parse(t.timestamp) < since || t.status === "error") continue;
    const v = Number(t.value || 0) / 1e18, to = lc(t.to?.hash);
    if (v > 0 && to && to !== w) legs.push({ tx: lc(t.hash), at: Date.parse(t.timestamp), kind: "eth", token: null, symbol: "ETH", to, amount: v, usd: t.exchange_rate ? v * Number(t.exchange_rate) : null });
  }
  const txs = [...new Set(legs.map((l) => l.tx))].slice(0, MAX_TX);

  // each transaction in full: who sent it, and whether anything came back to the wallet in it (a trade is not a wound)
  const full = new Map();
  let k = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (k < txs.length) {
      const h = txs[k++];
      const j = await bs(`/transactions/${h}`).catch(() => null);
      if (!j) continue;
      const back = (j.token_transfers || []).some((x) => lc(x.to?.hash) === w && lc(x.from?.hash) !== w);
      full.set(h, { from: lc(j.from?.hash), to: lc(j.to?.hash), method: j.method || j.decoded_input?.method_call || null, back, internalBack: false });
    }
  }));
  // ETH that came back inside the same transaction (a sale paid in ETH) shows as an internal transfer to the wallet
  const ins = await bsPages(`/addresses/${w}/internal-transactions?filter=to`, { pages: 2, until: since }).catch(() => []);
  for (const it of ins) { const h = lc(it.transaction_hash); if (full.has(h) && Number(it.value || 0) > 0) full.get(h).internalBack = true; }

  const K = await knownMap();
  const [approvals, permits] = await Promise.all([logsBy(APPROVAL, w), logsBy(P2_PERMIT, w)]);
  const approvedTo = new Map();        // spender → the approval transaction (latest)
  for (const l of approvals) if ((l.topics || []).length >= 3) approvedTo.set(lc("0x" + String(l.topics[2]).slice(26)), lc(l.transactionHash));
  const permitTo = new Map();
  for (const l of permits) if ((l.topics || []).length >= 4 && lc(l.address) === PERMIT2) permitTo.set(lc("0x" + String(l.topics[3]).slice(26)), lc(l.transactionHash));

  // the wounds: outflows with nothing coming back
  const wounds = [];
  for (const l of legs) {
    const t = full.get(l.tx);
    if (!t) continue;
    if (t.back || t.internalBack) continue;                       // a trade, a sale, a liquidity move with a return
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
      const j = await bs(`/addresses/${w}/token-transfers?filter=to&token=${token}`).catch(() => null);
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
  const isPlain = async (a) => { if (!plain.has(a)) plain.set(a, await isPlainWallet(a)); return plain.get(a); };
  const byRecipient = new Map();
  for (const x of wounds) if (x.sender === w) { const s = byRecipient.get(x.to) || []; s.push(x); byRecipient.set(x.to, s); }
  for (const x of wounds) {
    if (x.how === "poison") continue;
    if (x.sender !== w) {
      // taken by someone else: the spender is whoever called transferFrom (the transaction's target or its sender)
      const sp = [x.txTo, x.sender].find((a) => a && approvedTo.has(a)) || [x.txTo, x.sender].find((a) => a && permitTo.has(a)) || x.txTo || x.sender;
      if (approvedTo.has(sp)) { x.how = "approval"; x.permission = { spender: sp, tx: approvedTo.get(sp) }; }
      else if (permitTo.has(sp)) { x.how = "permit2"; x.permission = { spender: sp, tx: permitTo.get(sp) }; }
      else { x.how = "signature"; x.permission = { spender: sp, tx: null }; }
    } else {
      const same = byRecipient.get(x.to) || [];
      const assets = new Set(same.map((s) => s.token || "eth"));
      const span = Math.max(...same.map((s) => s.at)) - Math.min(...same.map((s) => s.at));
      x.how = assets.size >= 2 && span <= SWEEP_MS && (await isPlain(x.to)) ? "key" : "sent";
    }
  }

  // one verdict, the worst first: a leaked key needs a new wallet; a permission needs a revoke; a signed send needs care
  const real = wounds.filter((x) => x.how !== "poison");
  const has = (h) => real.some((x) => x.how === h);
  const verdict = !real.length ? "none" : has("key") ? "key" : has("approval") ? "approval" : has("permit2") || has("signature") ? "signature" : "sent";
  const VERDICT = {
    none: "No coin left this wallet without something coming back in the window read. If the loss is older, read a longer window (up to 30 days).",
    // look-alike traps alone are named in the timeline below, with their own warning
    key: "The coins were moved by transactions signed with this wallet's own key, several coins swept to one plain wallet in a short time. That is the pattern of a leaked private key or seed phrase. Treat the wallet as lost: move what is left to a brand-new wallet made on a clean device, and never type the old seed phrase anywhere.",
    approval: "The coins were taken by a contract or wallet that this wallet had approved earlier. Revoke that approval now (and any other open one) so it cannot take more; the key itself was not used.",
    signature: "The coins were taken with a signed message, not an approval transaction: a Permit or Permit2 signature the wallet gave on a site. Revoke the open allowances now, and do not sign messages on that site again.",
    sent: "The coins were sent by a transaction this wallet signed, with nothing coming back. If you did not mean to send them, you may have been tricked into signing it; check the transaction below.",
  };
  const NEXT = {
    none: ["Read a longer window if the loss is older.", "Check what can still move your coins below, and revoke what you do not use."],
    key: ["Make a new wallet on a clean device; do not import the old seed phrase into it.", "Move what is left from the old wallet to the new one, the most valuable first; the sweeper may be watching, so be quick.", "Revoke the open approvals below as you go.", "Seal this report and hand it to the exchange where the coins went and to the police."],
    approval: ["Revoke the approval named below, then every other open allowance you do not use.", "Seal this report and hand it to the exchange where the coins went and to the police.", "Your key was not used, so the wallet can stay in use once the permissions are closed."],
    signature: ["Revoke the open allowances below, Permit2 ones included.", "Do not sign messages on the site you signed on.", "Seal this report and hand it to the exchange where the coins went and to the police."],
    sent: ["Look at the transaction below: if you meant it, nothing is wrong.", "If you did not, revoke the open allowances below and stop using the site that asked for it.", "Seal this report and hand it to the exchange where the coins went and to the police."],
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
    lost: { coins: real.length, usd: usdLost ? Math.round(usdLost * 100) / 100 : null },
    traps: traps ? { count: traps, text: "Look-alike traps: a fake token showed a transfer from this wallet to an address that resembles one you really pay. Nothing was taken by it, but never copy an address from your history: check every character, or use Scar on troya.codes/suitors." } : null,
    timeline: wounds.sort((a, b) => a.at - b.at).map((x) => ({
      at: new Date(x.at).toISOString(), tx: x.tx, how: x.how, coin: x.how === "poison" ? String(x.symbol || "").replace(/[^\x20-\x7E]/g, "?") : x.symbol, token: x.token ? getAddress(x.token) : null, amount: x.amount, usd: x.usd != null ? Math.round(x.usd * 100) / 100 : null,
      to: getAddress(x.to), sentBy: x.sender ? getAddress(x.sender) : null, permission: x.permission ? { spender: getAddress(x.permission.spender), tx: x.permission.tx } : null,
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
  reportedAt = Date.now();
  return reported;
}
/** Trident's question: is this address named in Machaon reports, by how many wallets? */
export async function flagged(address) {
  if (!isAddress(String(address || ""))) return null;
  const r = (await reportedMap()).get(lc(address));
  if (!r) return null;
  const n = (r.wallets || []).length;
  return { wallets: n, level: n >= 2 ? "block" : "warn", first: r.first, last: r.last };
}

/** The sealed file: the report, sealed by Troya Seal; its attackers go to Trident. */
async function sealReport(body = {}) {
  const v = await diagnose(body.wallet, { days: body.days });
  if (v.verdict === "none") throw new HttpError(400, "Nothing left this wallet without a return in that window, so there is nothing to seal. Try a longer window.");
  const { seal } = await import("./seal.mjs");
  const file = { kind: "Troya Machaon report", version: 1, ...v };
  const receipt = await seal("machaon", v.wallet, file, `Machaon: ${v.verdict}, ${v.lost.coins} coin(s) out of ${short(v.wallet)}`);
  if (store && v.attackers.length) {
    const { keccak256, toUtf8Bytes } = await import("ethers");
    const wh = keccak256(toUtf8Bytes(lc(v.wallet))).slice(0, 18);   // the victim is kept as a short hash, not the address
    await store.update(REPORTS, { addresses: {}, reports: 0 }, (d) => {
      d.addresses ||= {};
      for (const a of v.attackers) {
        const r = d.addresses[lc(a.address)] || { wallets: [], first: a.first, last: a.last };
        if (!r.wallets.includes(wh)) r.wallets.push(wh);
        r.first = r.first < a.first ? r.first : a.first; r.last = r.last > a.last ? r.last : a.last;
        d.addresses[lc(a.address)] = r;
      }
      d.reports = (d.reports || 0) + 1;
      return d;
    });
    reported = null;
  }
  return { file, receipt, verify: receipt?.hash ? `https://troya.codes/api/seal/r/${receipt.hash}` : null };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/machaon", async () => {
    const d = await store.readJson(REPORTS, { addresses: {}, reports: 0 });
    return { reports: d.reports || 0, reportedAddresses: Object.keys(d.addresses || {}).length };
  }, { weight: 1 });
  r.get("/api/machaon/:wallet", ({ params, query }) => diagnose(params.wallet, { days: query?.days }), { weight: 5, perMin: 8 });
  r.post("/api/machaon/seal", ({ body }) => sealReport(body || {}), { weight: 6, perMin: 4 });
}
