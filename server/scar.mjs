// F72 Scar (V11 Penelope, 30 Nov 2026): the shield against look-alike addresses. Eurycleia knew the real Odysseus by the
// scar on his leg; a look-alike address has no scar. Address poisoning: a scammer sends you a zero-value or dust transfer from
// an address whose first and last characters match one you really send to, hoping you copy it from your history next time.
//
// For a wallet (Blockscout PRO, token transfers in and out): the addresses it really sends to, the incoming transfers from
// look-alikes of them, zero-value transfers from strangers, and tokens or senders Blockscout already marks as scams. With
// ?to=0x… it also judges one destination before you send: one you used, a look-alike of one you used, or a new address.
// Read only.
import { getAddress, isAddress } from "ethers";
import { HttpError } from "./api.mjs";

const lc = (a) => String(a || "").toLowerCase();
const memo = new Map();
const looksLike = (a, b) => { const x = lc(a).slice(2), y = lc(b).slice(2); return x !== y && x.slice(0, 4) === y.slice(0, 4) && x.slice(-4) === y.slice(-4); };

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// Blockscout answers 429 when the shared key is busy (20 Dec 2026: its credits ran out and it throttles hard): wait and ask again
async function bs(path) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const url = key ? `https://api.blockscout.com/4663/api/v2${path}` : `https://robinhoodchain.blockscout.com/api/v2${path}`;
  for (let t = 0; ; t++) {
    const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) });
    if (r.status === 429 && t < 3) { await sleep(700 * (t + 1) + Math.random() * 400); continue; }
    if (!r.ok) throw new Error(`Blockscout ${r.status}`);
    return r.json();
  }
}
async function transfers(w, filter, pages = 4) {
  const out = [];
  let params = "";
  for (let i = 0; i < pages; i++) {
    // 20 Dec 2026: a failed page used to read as "no transfers", so a busy explorer turned a known address into "new" and
    // hid look-alikes. An unread page is an error now.
    const j = await bs(`/addresses/${w}/token-transfers?type=ERC-20&filter=${filter}${params}`);
    out.push(...(j?.items || []));
    if (!j?.next_page_params) break;
    params = "&" + new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)])).toString();
  }
  return out;
}

export async function scar(wallet, to = null) {
  if (!isAddress(String(wallet || ""))) throw new HttpError(400, "Send a wallet address (0x + 40 hex characters).");
  if (to && !isAddress(String(to))) throw new HttpError(400, "to= must be an address (0x + 40 hex characters).");
  const w = getAddress(lc(wallet));
  let base = memo.get(lc(w));
  if (!base || Date.now() - base.at > 5 * 60_000) {
    const [outs, ins] = await Promise.all([transfers(w, "from"), transfers(w, "to")]).catch(() => { throw new HttpError(503, "This wallet's transfer history could not be read right now (the explorer data source is busy). Nothing was judged, so this is not a clean result. Try again in a minute."); });
    const sentTo = new Map();
    for (const t of outs) { const a = lc(t.to?.hash); if (a && a !== lc(w)) sentTo.set(a, (sentTo.get(a) || 0) + 1); }
    const real = [...sentTo.keys()];
    const poison = [], zero = [], flagged = [];
    for (const t of ins) {
      const from = lc(t.from?.hash); if (!from || from === lc(w)) continue;
      const value = String(t.total?.value ?? "0"), sym = t.token?.symbol || "token";
      const twin = real.find((r) => looksLike(from, r));
      if (twin) poison.push({ from: getAddress(from), mimics: getAddress(twin), token: sym, zeroValue: value === "0", at: t.timestamp || null });
      else if (value === "0" && !sentTo.has(from)) zero.push({ from: getAddress(from), token: sym, at: t.timestamp || null });
      if (t.token?.is_scam || t.from?.is_scam || (t.token?.reputation && t.token.reputation !== "ok")) flagged.push({ from: getAddress(from), token: sym, tokenAddress: t.token?.address_hash || t.token?.address || null, at: t.timestamp || null });
    }
    base = { at: Date.now(), v: { wallet: w, chain: "Robinhood Chain", checkedAt: new Date().toISOString(), sentToCount: real.length, realRecipients: real, poison, zeroFromStrangers: zero.slice(0, 20), flagged: flagged.slice(0, 20), read: { outgoing: outs.length, incoming: ins.length } } };
    memo.set(lc(w), base);
    if (memo.size > 300) memo.delete(memo.keys().next().value);
  }
  const v = { ...base.v };
  const realSet = new Set(v.realRecipients);
  if (to) {
    const t = lc(to);
    const twin = v.realRecipients.find((r) => looksLike(t, r));
    const poisoned = v.poison.some((p) => lc(p.from) === t);
    v.destination = realSet.has(t) ? { address: getAddress(t), verdict: "known", line: "You have sent to this exact address before." }
      : poisoned || twin ? { address: getAddress(t), verdict: "look-alike", line: `Do not send. This address only looks like ${getAddress(twin || v.poison.find((p) => lc(p.from) === t).mimics)}, one you really use: same start and end, different middle. That is address poisoning.` }
      : { address: getAddress(t), verdict: "new", line: "You have never sent to this address. Check every character, not just the start and the end." };
  }
  delete v.realRecipients;
  v.note = "Address poisoning: scammers send zero-value or dust transfers from addresses that start and end like ones you use, hoping you copy them from your history. Always paste from your own address book, never from recent activity. Read only.";
  return v;
}

export async function register(r) {
  r.get("/api/scar/:wallet", ({ params, query }) => scar(params.wallet, query?.to || null), { weight: 3, perMin: 10 });
}
export const _test = { looksLike };
