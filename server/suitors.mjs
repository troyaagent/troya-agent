// F71 Suitors (V11 Penelope, 30 Nov 2026): every permission that can move a wallet's coins on Robinhood Chain, in one list.
// The 108 suitors filled Penelope's house and ate through what was hers while everyone was too polite to throw them out. A
// wallet's old approvals are the same: forgotten permissions that let a contract (or a drainer) take coins later.
//
// For a wallet: the tokens it holds or has moved (Blockscout PRO), then for each token every Approval it ever gave (the full
// chain history, read with the token as the log filter, which the wide RPC allows), the allowance that is still live today,
// and the same for Permit2. Each spender is judged with Trident's rules: a plain wallet that can move your coins is the drainer
// pattern (danger); an unlimited allowance to a contract nobody has verified is a warning. Read only: nothing is signed or sent.
import { getAddress, isAddress, id as keccakId, AbiCoder } from "ethers";
import { HttpError } from "./api.mjs";

const APPROVAL = keccakId("Approval(address,address,uint256)");
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const P2_APPROVAL = keccakId("Approval(address,address,address,uint160,uint48)");
const P2_PERMIT = keccakId("Permit(address,address,address,uint160,uint48,uint48)");
const MAX_TOKENS = 60, UNLIMITED = 2n ** 200n;
const coder = AbiCoder.defaultAbiCoder();
const lc = (a) => String(a || "").toLowerCase();
const topicOf = (a) => "0x" + lc(a).slice(2).padStart(64, "0");
const addrOf = (t) => getAddress("0x" + String(t).slice(26));
const memo = new Map();

async function R() { return import("./robinhood.mjs"); }
async function rpc(method, params, opts = {}) { const r = await R(); return r.rpc("robinhood", method, params, opts); }
async function wideLogs(filter) { const r = await R(); return r.rpc("robinhood", "eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest", ...filter }], { only: r.CHAINS.robinhood.wide, timeoutMs: 30_000 }); }
const call = (to, data) => rpc("eth_call", [{ to, data }, "latest"]);

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// Blockscout answers 429 when the shared key is busy (20 Dec 2026: its credits ran out and it throttles hard): wait and ask again
async function bs(path) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const url = key ? `https://api.blockscout.com/4663/api/v2${path}` : `https://robinhoodchain.blockscout.com/api/v2${path}`;
  for (let t = 0; ; t++) {
    const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(15_000) });
    if (r.status === 429 && t < 3) { await sleep(700 * (t + 1) + Math.random() * 400); continue; }
    if (!r.ok) throw new Error(`Blockscout ${r.status}`);
    return r.json();
  }
}
// Blockscout's indexed log search (Etherscan style) covers the whole chain in one query per page, with no block-range limit
async function logsBy(topic0, owner, pages = 5) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const base = key ? "https://api.blockscout.com/4663/api" : "https://robinhoodchain.blockscout.com/api";
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const q = new URLSearchParams({ module: "logs", action: "getLogs", fromBlock: "0", toBlock: "latest", topic0, topic1: topicOf(owner), topic0_1_opr: "and", page: String(page), offset: "1000" });
    let r = null;
    for (let t = 0; t < 4; t++) {
      r = await fetch(`${base}?${q}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null);
      if (Array.isArray(r?.result)) break;
      await sleep(800 * (t + 1) + Math.random() * 400);
    }
    // 20 Dec 2026: a 429 used to read as "no approvals", so a busy explorer showed every wallet clean. Unread is an error now.
    if (!Array.isArray(r?.result)) throw new Error("approval history unread: " + String(r?.error || r?.message || "no answer").slice(0, 80));
    const items = r.result;
    out.push(...items);
    if (items.length < 1000) break;
  }
  return out;
}
async function tokenSet(w) {
  const set = new Set();
  const [held, moved] = await Promise.all([bs(`/addresses/${w}/tokens?type=ERC-20`).catch(() => null), bs(`/addresses/${w}/token-transfers?type=ERC-20`).catch(() => null)]);
  for (const it of held?.items || []) if (it.token?.address_hash || it.token?.address) set.add(lc(it.token.address_hash || it.token.address));
  for (const it of moved?.items || []) if (it.token?.address_hash || it.token?.address) set.add(lc(it.token.address_hash || it.token.address));
  return [...set].slice(0, MAX_TOKENS);
}
const names = new Map();
async function nameOf(a) {
  if (names.has(a)) return names.get(a);
  const j = await bs(`/addresses/${a}`).catch(() => null);
  const v = j ? { name: j.name || (j.implementations || [])[0]?.name || null, verified: !!(j.is_verified || (j.implementations || []).length), contract: !!j.is_contract } : null;
  if (v) names.set(a, v);
  return v;
}
async function symbolOf(t) {
  const h = await call(t, "0x95d89b41").catch(() => null);
  try { return coder.decode(["string"], h)[0].slice(0, 16); } catch { return null; }
}
async function decimalsOf(t) { const h = await call(t, "0x313ce567").catch(() => null); try { return Number(BigInt(h)); } catch { return 18; } }

async function judge(spender) {
  const code = await rpc("eth_getCode", [spender, "latest"]).catch(() => null);
  const info = await nameOf(lc(spender));
  if (code === "0x" || code === "0x0") return { risk: "danger", label: "a plain wallet", why: "A plain wallet, not a contract, can move these coins. That is the drainer pattern: revoke it." };
  if (!info) return { risk: null, label: "a contract (its name could not be read right now)", verified: null };
  return { risk: null, label: info.name || "an unnamed contract", verified: !!info.verified };
}

async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } })); return out; }

export async function suitors(wallet) {
  if (!isAddress(String(wallet || ""))) throw new HttpError(400, "Send a wallet address (0x + 40 hex characters).");
  const w = getAddress(lc(wallet));
  const hit = memo.get(lc(w));
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;
  const UNREAD = "The approval history could not be read right now (the explorer data source is busy). Nothing was judged, so this is not a clean result. Try again in a minute.";
  const logs = await logsBy(APPROVAL, w).catch(() => { throw new HttpError(503, UNREAD); });
  const pairs = [...new Set(logs.filter((l) => (l.topics || []).length >= 3).map((l) => `${lc(l.address)}:${lc(addrOf(l.topics[2]))}`))].slice(0, 300);
  const tokens = [...new Set(pairs.map((k) => k.split(":")[0]))];
  const found = [];
  // an allowance the node did not answer for is not a zero allowance (Polites, node-off round, 22 Dec 2026). A revert is an
  // answer (the token has no such allowance: null, as before); a node that did not answer gets one more try, then the whole
  // list is unread: a 503, never "0 live permissions"
  let unreadN = 0;
  const live = async (to, data) => {
    for (let t = 0; t < 2; t++) {
      try { return await call(to, data); }
      catch (e) { if (!(e instanceof HttpError) && e?.name !== "TypeError" && "data" in Object(e)) return null; if (!t) await sleep(800); }
    }
    unreadN++;
    return null;
  };
  await pool(pairs, 6, async (key) => {
    const [t, sp] = key.split(":");
    const h = await live(t, "0xdd62ed3e" + lc(w).slice(2).padStart(64, "0") + sp.slice(2).padStart(64, "0"));
    const amt = (() => { try { return BigInt(h); } catch { return 0n; } })();
    if (amt > 0n) found.push({ kind: "approval", token: t, spender: sp, amount: amt });
  });
  // Permit2: the allowance a token approval to Permit2 hands on to apps, each with its own amount and expiry
  const p2logs = async (topic0) => {
    try { const r = await R(); return await r.rpc("robinhood", "eth_getLogs", [{ address: PERMIT2, fromBlock: "0x0", toBlock: "latest", topics: [topic0, topicOf(w)] }], { only: r.CHAINS.robinhood.wide, timeoutMs: 30_000 }); }
    catch { return logsBy(topic0, w, 2).catch(() => { throw new HttpError(503, UNREAD); }); }
  };
  const p2 = [...(await p2logs(P2_APPROVAL)), ...(await p2logs(P2_PERMIT))].filter((l) => (l.topics || []).length >= 4 && lc(l.address) === lc(PERMIT2));
  for (const key of new Set(p2.map((l) => `${lc(addrOf(l.topics[2]))}:${lc(addrOf(l.topics[3]))}`))) {
    const [t, sp] = key.split(":");
    const h = await live(PERMIT2, "0x927da105" + [w, t, sp].map((a) => lc(a).slice(2).padStart(64, "0")).join(""));
    try { const [amount, expiration] = coder.decode(["uint160", "uint48", "uint48"], h); if (amount > 0n && Number(expiration) * 1000 > Date.now()) found.push({ kind: "permit2", token: t, spender: sp, amount, expires: Number(expiration) * 1000 }); } catch {}
  }
  if (unreadN) throw new HttpError(503, `The live allowances could not be read right now (Robinhood Chain did not answer for ${unreadN} of them). Nothing was judged, so this is not a clean result. Try again in a minute.`);
  const rows = await pool(found, 4, async (f) => {
    const [sym, dec, j] = await Promise.all([symbolOf(f.token), decimalsOf(f.token), judge(f.spender)]);
    const unlimited = f.amount >= UNLIMITED;
    let risk = j.risk, why = j.why || null;
    if (!risk && j.verified === null) { risk = unlimited ? "warn" : "ok"; why = unlimited ? "Unlimited, to a contract that could not be looked up right now. Keep it only if you still use that app." : "A limited allowance to a contract."; }
    if (!risk) { risk = unlimited && !j.verified ? "warn" : "ok"; why = unlimited && !j.verified ? "An unlimited allowance to a contract whose code is not verified. Keep it only if you still use that app." : unlimited ? "Unlimited, to a verified contract. Fine while you use it; revoke when you stop." : "A limited allowance to a contract."; }
    return { kind: f.kind, token: getAddress(f.token), symbol: sym, spender: getAddress(f.spender), spenderName: j.label, unlimited, amount: unlimited ? "unlimited" : (Number(f.amount) / 10 ** dec).toLocaleString("en-US", { maximumFractionDigits: 4 }), expires: f.expires ? new Date(f.expires).toISOString() : null, risk, why };
  });
  const order = { danger: 0, warn: 1, ok: 2 };
  const list = rows.filter(Boolean).sort((a, b) => order[a.risk] - order[b.risk]);
  const v = { wallet: w, chain: "Robinhood Chain", checkedAt: new Date().toISOString(), tokensScanned: tokens.length, live: list.length,
    danger: list.filter((x) => x.risk === "danger").length, warn: list.filter((x) => x.risk === "warn").length, approvals: list,
    note: "Every allowance that can still move coins from this wallet, with the token and Permit2 history read from the whole chain. Read only. To revoke, approve 0 for that spender from your own wallet (revoke.cash works on Robinhood Chain)." };
  memo.set(lc(w), { at: Date.now(), v });
  if (memo.size > 300) memo.delete(memo.keys().next().value);
  return v;
}

export async function register(r) {
  r.get("/api/suitors/:wallet", ({ params }) => suitors(params.wallet), { weight: 3, perMin: 10 });
}
