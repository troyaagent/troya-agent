// F73 Philoetius (V11 Penelope, 30 Nov 2026): revoked for you. Philoetius the cowherd stayed loyal through the twenty
// years and, when the suitors were struck down, barred the doors so none could get away with what was not theirs. Here a
// permission that turns dangerous is shut for you, and the helper that does it can only shut, never move a coin:
//   · Suitors (F71) lists every live allowance a wallet has given on Robinhood Chain, with its risk.
//   · Revoke now: the zeroing transaction for each one (approve 0, or Permit2 approve 0 and expired), signed in your wallet;
//     every Permit2 allowance in one lockdown transaction.
//   · A guard: you sign, ahead of time, a permit whose value is zero (EIP-2612 on tokens that have it, Permit2's PermitSingle
//     with amount 0 and expiry 0 for Permit2 allowances). Such a signature can only set that one allowance to zero: it
//     cannot raise it, cannot move a coin and cannot touch any other spender. Troya keeps it and watches the spender. When
//     a trigger fires (the spender lands on the exploit list, it turns out to be a plain wallet, its code changes, or the
//     allowance sits unused for the days you chose), Troya sends the permit and pays the gas from its sponsor wallet.
//     If the permit no longer works (you used the token's permit since, so its nonce moved), you are told to sign again.
//   · PHILOETIUS_SEND=live sends; anything else rehearses the revoke on chain and sends you the one-tap revoke instead.
//   GET  /api/philoetius/:wallet     allowances with their revoke transaction and what a guard would need signed
//   POST /api/philoetius/arm         { wallet, kind, token, spender, nonce, deadline, signature, rules }
//   POST /api/philoetius/disarm      { id }  (signed in as the wallet)
//   GET  /api/philoetius             guards armed and fired, the exploit list, the sending mode
import { Interface, getAddress, isAddress, TypedDataEncoder, verifyTypedData, keccak256, AbiCoder, Signature } from "ethers";
import { randomBytes } from "node:crypto";
import { HttpError } from "./api.mjs";

const FILE = "philoetius.json";            // { guards: [guard], fired: n }
const EXPLOITS = "philoetius-exploits.json"; // [{ address, label, source, at }], kept by the team
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const DAY = 86400e3, YEAR_S = 365 * 86400;
const lc = (s) => String(s ?? "").toLowerCase();
const coder = AbiCoder.defaultAbiCoder();
let store = null, busy = false;

export const erc = new Interface([
  "function approve(address,uint256) returns (bool)", "function nonces(address) view returns (uint256)", "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
  "function name() view returns (string)", "function version() view returns (string)", "function allowance(address,address) view returns (uint256)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
]);
export const p2 = new Interface([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)", "function lockdown((address token, address spender)[] approvals)",
  "function allowance(address, address, address) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)",
]);
export const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };
export const P2_TYPES = {
  PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }, { name: "sigDeadline", type: "uint256" }],
  PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }],
};
export const P2_DOMAIN = { name: "Permit2", chainId: 4663, verifyingContract: PERMIT2 };

async function R() { return import("./robinhood.mjs"); }
const call = async (to, data) => (await R()).rpc("robinhood", "eth_call", [{ to, data }, "latest"], { timeoutMs: 12_000 });
const tryCall = (to, data) => call(to, data).catch(() => null);
const dec = (iface, fn, raw) => { try { return raw ? iface.decodeFunctionResult(fn, raw) : null; } catch { return null; } };

/** The EIP-712 domain a token's permit uses, or null when it has no EIP-2612 permit Troya can rebuild exactly. */
export async function permitDomain(token) {
  const t = getAddress(lc(token));
  const d = dec(erc, "eip712Domain", await tryCall(t, erc.encodeFunctionData("eip712Domain")));
  const sep = dec(erc, "DOMAIN_SEPARATOR", await tryCall(t, erc.encodeFunctionData("DOMAIN_SEPARATOR")))?.[0] || null;
  const hasNonces = !!dec(erc, "nonces", await tryCall(t, erc.encodeFunctionData("nonces", [t])));
  if (!hasNonces || (!d && !sep)) return null;
  const tries = [];
  if (d) tries.push({ name: d.name, version: d.version, chainId: Number(d.chainId), verifyingContract: getAddress(d.verifyingContract) });
  const name = dec(erc, "name", await tryCall(t, erc.encodeFunctionData("name")))?.[0];
  const ver = dec(erc, "version", await tryCall(t, erc.encodeFunctionData("version")))?.[0];
  if (name != null) for (const v of [ver, "1", "2"].filter((x) => x != null)) tries.push({ name, version: v, chainId: 4663, verifyingContract: t });
  if (name != null) tries.push({ name, chainId: 4663, verifyingContract: t });
  for (const dom of tries) if (!sep || TypedDataEncoder.hashDomain(dom) === sep) return dom;
  return null;
}

/** What the wallet signs to arm a guard: the typed data, built so that the amount can only be zero. */
export async function guardPayload(kind, wallet, token, spender, now = Date.now()) {
  const w = getAddress(lc(wallet)), t = getAddress(lc(token)), s = getAddress(lc(spender));
  const deadline = Math.floor(now / 1000) + YEAR_S;
  if (kind === "permit2") {
    const a = dec(p2, "allowance", await tryCall(PERMIT2, p2.encodeFunctionData("allowance", [w, t, s])));
    if (!a) return null;
    const message = { details: { token: t, amount: "0", expiration: "0", nonce: a.nonce.toString() }, spender: s, sigDeadline: String(deadline) };
    return { kind, domain: P2_DOMAIN, types: P2_TYPES, primaryType: "PermitSingle", message, nonce: a.nonce.toString(), deadline };
  }
  const domain = await permitDomain(t);
  if (!domain) return null;
  const n = dec(erc, "nonces", await tryCall(t, erc.encodeFunctionData("nonces", [w])))?.[0];
  if (n == null) return null;
  const message = { owner: w, spender: s, value: "0", nonce: n.toString(), deadline: String(deadline) };
  return { kind: "permit", domain, types: PERMIT_TYPES, primaryType: "Permit", message, nonce: n.toString(), deadline };
}

/** The transaction that uses a guard: anyone may send it, and all it can do is set that allowance to zero. */
export function guardTx(g) {
  if (g.kind === "permit2") {
    return { to: PERMIT2, data: p2.encodeFunctionData("permit", [g.wallet, [[g.token, 0n, 0n, BigInt(g.nonce)], g.spender, BigInt(g.deadline)], g.signature]) };
  }
  const sig = Signature.from(g.signature);
  return { to: g.token, data: erc.encodeFunctionData("permit", [g.wallet, g.spender, 0n, BigInt(g.deadline), sig.v, sig.r, sig.s]) };
}
/** The signer of a guard's signature over the zero-value permit rebuilt from its fields (never from the client's message). */
export function guardSigner(g, domain) {
  if (g.kind === "permit2") return verifyTypedData(P2_DOMAIN, P2_TYPES, { details: { token: g.token, amount: 0n, expiration: 0n, nonce: BigInt(g.nonce) }, spender: g.spender, sigDeadline: BigInt(g.deadline) }, g.signature);
  return verifyTypedData(domain, PERMIT_TYPES, { owner: g.wallet, spender: g.spender, value: 0n, nonce: BigInt(g.nonce), deadline: BigInt(g.deadline) }, g.signature);
}
export const revokeTx = (a) => a.kind === "permit2"
  ? { to: PERMIT2, data: p2.encodeFunctionData("approve", [a.token, a.spender, 0n, 0n]), label: `Revoke ${a.symbol || "the token"} on Permit2 for ${a.spenderName || "this spender"}` }
  : { to: a.token, data: erc.encodeFunctionData("approve", [a.spender, 0n]), label: `Revoke ${a.symbol || "the token"} for ${a.spenderName || "this spender"}` };

async function codeMark(spender) {
  const r = await R();
  const code = await r.rpc("robinhood", "eth_getCode", [spender, "latest"], { timeoutMs: 12_000 }).catch(() => null);
  const impl = await r.rpc("robinhood", "eth_getStorageAt", [spender, IMPL_SLOT, "latest"], { timeoutMs: 12_000 }).catch(() => null);
  return { codeHash: code && code !== "0x" ? keccak256(code) : null, impl: impl && /^0x[0-9a-f]+$/i.test(impl) && BigInt(impl) !== 0n ? impl : null, plain: code === "0x" || code === "0x0" };
}
const sendMode = () => (process.env.PHILOETIUS_SEND === "live" ? "live" : "rehearsal");

export async function overview(wallet) {
  if (!isAddress(String(wallet || ""))) throw new HttpError(400, "Send a wallet address (0x + 40 hex characters).");
  const w = getAddress(lc(wallet));
  const { suitors } = await import("./suitors.mjs");
  const s = await suitors(w);
  const d = await store.readJson(FILE, { guards: [] });
  const mine = (d.guards || []).filter((g) => lc(g.wallet) === lc(w));
  const domains = new Map();
  const approvals = [];
  for (const a of s.approvals) {
    let can = null;
    if (a.kind === "permit2") can = "permit2";
    else {
      if (!domains.has(lc(a.token))) domains.set(lc(a.token), await permitDomain(a.token).catch(() => null));
      can = domains.get(lc(a.token)) ? "permit" : null;
    }
    const g = mine.filter((x) => lc(x.token) === lc(a.token) && lc(x.spender) === lc(a.spender) && x.kind === (a.kind === "permit2" ? "permit2" : "permit")).sort((p, q) => q.armedAt - p.armedAt)[0] || null;
    approvals.push({ ...a, revoke: revokeTx(a), guard: { can, why: can ? null : "This token has no permit Troya can use, so only you can revoke it: use Revoke now.", armed: g ? { id: g.id, status: g.status, armedAt: g.armedAt, rules: g.rules, fired: g.fired || null } : null } });
  }
  const p2list = s.approvals.filter((a) => a.kind === "permit2");
  return { wallet: w, checkedAt: s.checkedAt, live: s.live, danger: s.danger, warn: s.warn, approvals,
    lockdown: p2list.length ? { to: PERMIT2, data: p2.encodeFunctionData("lockdown", [p2list.map((a) => [a.token, a.spender])]), label: `Revoke all ${p2list.length} Permit2 allowances in one transaction` } : null,
    sending: sendMode(),
    note: "A guard is a permit you sign whose value is zero: it can only set that one allowance to zero, never raise it or move a coin. Troya sends it when a trigger fires and pays the gas." };
}

async function exploits() { return (await store.readJson(EXPLOITS, [])).filter((x) => isAddress(x.address || "")); }
export async function arm(body) {
  const w = getAddress(lc(body?.wallet || "0x")), t = getAddress(lc(body?.token || "0x")), s = getAddress(lc(body?.spender || "0x"));
  const kind = body?.kind === "permit2" ? "permit2" : "permit";
  const g = { wallet: w, token: t, spender: s, kind, nonce: String(BigInt(body?.nonce ?? -1)), deadline: String(BigInt(body?.deadline ?? 0)), signature: String(body?.signature || "") };
  if (BigInt(g.deadline) * 1000n < BigInt(Date.now() + 30 * DAY)) throw new HttpError(400, "The guard's deadline is too close; sign a fresh one.");
  if (!/^0x[0-9a-fA-F]{130}$/.test(g.signature)) throw new HttpError(400, "Sign the guard in your wallet first.");
  const domain = kind === "permit" ? await permitDomain(t) : P2_DOMAIN;
  if (!domain) throw new HttpError(400, "This token has no permit Troya can use. Revoke it yourself with Revoke now.");
  let signer = null;
  try { signer = guardSigner(g, domain); } catch { signer = null; }
  if (!signer || lc(signer) !== lc(w)) throw new HttpError(400, "That signature is not from this wallet over a zero-value permit. Contract wallets: use Revoke now.");
  // rehearse it once now: the permit must work on chain today (right nonce, right domain)
  const { sponsorAddress } = await import("./gas.mjs");
  const from = await sponsorAddress().catch(() => null);
  const tx = guardTx(g);
  const ok = await (await R()).rpc("robinhood", "eth_call", [{ from: from || undefined, to: tx.to, data: tx.data }, "latest"], { timeoutMs: 12_000 }).then(() => true).catch(() => false);
  if (!ok) throw new HttpError(400, "The signed permit does not work on chain right now (its nonce may have moved). Sign it again.");
  const rules = { exploit: true, plainWallet: true, codeChanged: body?.rules?.codeChanged !== false, unusedDays: [30, 90, 180].includes(Number(body?.rules?.unusedDays)) ? Number(body.rules.unusedDays) : null };
  const mark = await codeMark(s);
  const rec = { id: randomBytes(6).toString("hex"), ...g, rules, armedAt: Date.now(), status: "armed", mark };
  await store.update(FILE, { guards: [] }, (d) => {
    d.guards = (d.guards || []).filter((x) => !(lc(x.wallet) === lc(w) && lc(x.token) === lc(t) && lc(x.spender) === lc(s) && x.kind === kind && x.status === "armed"));
    d.guards.push(rec);
    d.guards = d.guards.slice(-5000);
    return d;
  });
  return { id: rec.id, status: "armed", rules, note: `Guard armed. Troya watches ${s.slice(0, 8)}… and sends this zero-value permit if a trigger fires.` };
}

/* ---------- the watch ---------- */
async function usedSince(g, sinceMs) {
  // a transfer of this token out of the wallet in a transaction sent to the spender counts as use
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const base = key ? "https://api.blockscout.com/4663/api/v2" : "https://robinhoodchain.blockscout.com/api/v2";
  const hdr = key ? { authorization: `Bearer ${key}` } : {};
  const j = await fetch(`${base}/addresses/${g.wallet}/token-transfers?type=ERC-20&filter=from&token=${g.token}`, { headers: hdr, signal: AbortSignal.timeout(15_000) }).then((x) => x.json()).catch(() => null);
  for (const it of (j?.items || []).slice(0, 15)) {
    const t = Date.parse(it.timestamp || "") || 0;
    if (t < sinceMs) break;
    const tx = await fetch(`${base}/transactions/${it.transaction_hash || it.tx_hash}`, { headers: hdr, signal: AbortSignal.timeout(15_000) }).then((x) => x.json()).catch(() => null);
    if (lc(tx?.to?.hash) === lc(g.spender) || lc(it.to?.hash) === lc(g.spender)) return true;
  }
  return false;
}
export function triggerOf(g, { exploitList = [], mark = null, unused = false } = {}) {
  const hit = exploitList.find((x) => lc(x.address) === lc(g.spender));
  if (g.rules.exploit && hit) return `${g.spender.slice(0, 8)}… is on the exploit list (${hit.label || hit.source || "reported"}).`;
  if (g.rules.plainWallet && mark?.plain) return `${g.spender.slice(0, 8)}… is a plain wallet, not a contract: the drainer pattern.`;
  if (g.rules.codeChanged && mark && g.mark && ((g.mark.codeHash && mark.codeHash !== g.mark.codeHash) || (lc(g.mark.impl || "") !== lc(mark.impl || "")))) return `The code behind ${g.spender.slice(0, 8)}… changed since you armed the guard.`;
  if (g.rules.unusedDays && unused) return `Unused for ${g.rules.unusedDays} days.`;
  return null;
}
async function fire(g, why) {
  const { addInbox } = await import("./inbox.mjs");
  const tx = guardTx(g);
  const gas = await import("./gas.mjs");
  const from = await gas.sponsorAddress().catch(() => null);
  const works = await (await R()).rpc("robinhood", "eth_call", [{ from: from || undefined, to: tx.to, data: tx.data }, "latest"], { timeoutMs: 12_000 }).then(() => true).catch(() => false);
  const site = `troya.codes/philoetius?wallet=${g.wallet}`;
  if (!works) {
    await addInbox(g.wallet, { kind: "philoetius", title: "Philoetius: a guard needs a new signature", body: `${why} Your signed permit for this allowance no longer works on chain, so it could not be sent. Revoke it now: ${site}` });
    return { status: "stale", why, at: Date.now() };
  }
  if (sendMode() !== "live") {
    await addInbox(g.wallet, { kind: "philoetius", title: "Philoetius: revoke this allowance", body: `${why} Your guard was rehearsed on chain and works. Revoke it with one tap: ${site}` });
    return { status: "armed", rehearsed: { why, at: Date.now() } };
  }
  const out = await gas.sponsorTx({ to: tx.to, data: tx.data, kind: "philoetius-revoke", maxEth: 0.0003 });
  if (out.status === 1) {
    await addInbox(g.wallet, { kind: "philoetius", title: "Philoetius revoked an allowance for you", body: `${why} The allowance is now zero; Troya paid the gas. https://robinhoodchain.blockscout.com/tx/${out.hash}` });
    import("./seal.mjs").then((m) => m.seal("philoetius", g.wallet, { token: g.token, spender: g.spender, why, tx: out.hash }, `Philoetius revoked ${g.token.slice(0, 10)} for ${g.spender.slice(0, 10)}`)).catch(() => {});
    return { status: "fired", why, tx: out.hash, at: Date.now() };
  }
  return { status: "armed", lastError: "the revoke did not go through", at: Date.now() };
}
const applyPatch = (g, patch) => store.update(FILE, { guards: [] }, (x) => { const k = (x.guards || []).find((y) => y.id === g.id); if (k) Object.assign(k, patch, patch.status === "fired" ? { fired: { why: patch.why, tx: patch.tx, at: patch.at } } : {}); if (patch.status === "fired") x.fired = (x.fired || 0) + 1; return x; });
/** Ops (tools/ops/philoetius_fire.mjs): fires one armed guard now, on the owner's request, by the same path a trigger takes. */
export async function fireNow(id, why = "Sent on the owner's request (live test).") {
  const d = await store.readJson(FILE, { guards: [] });
  const g = (d.guards || []).find((x) => x.id === String(id) && x.status === "armed");
  if (!g) throw new Error("No armed guard with that id.");
  const patch = await fire(g, why);
  await applyPatch(g, patch);
  return patch;
}
async function tick() {
  if (busy || !store) return;
  busy = true;
  try {
    const d = await store.readJson(FILE, { guards: [] });
    const armed = (d.guards || []).filter((g) => g.status === "armed" && BigInt(g.deadline) * 1000n > BigInt(Date.now()));
    if (!armed.length) return;
    const list = await exploits();
    const marks = new Map();
    for (const g of armed) {
      try {
        // already zero (revoked by hand or spent): the guard is done
        const left = g.kind === "permit2" ? dec(p2, "allowance", await tryCall(PERMIT2, p2.encodeFunctionData("allowance", [g.wallet, g.token, g.spender]))) : dec(erc, "allowance", await tryCall(g.token, erc.encodeFunctionData("allowance", [g.wallet, g.spender])));
        const amount = left ? BigInt(left[0]) : null;
        const expired = g.kind === "permit2" && left && Number(left[1]) * 1000 < Date.now();
        let patch = null;
        if (amount === 0n || expired) patch = { status: "done", doneWhy: "The allowance is already zero.", doneAt: Date.now() };
        else {
          if (!marks.has(lc(g.spender))) marks.set(lc(g.spender), await codeMark(g.spender));
          const unused = g.rules.unusedDays && Date.now() - g.armedAt > g.rules.unusedDays * DAY && Date.now() - (g.lastUseCheck || 0) > DAY ? !(await usedSince(g, Date.now() - g.rules.unusedDays * DAY)) : false;
          const why = triggerOf(g, { exploitList: list, mark: marks.get(lc(g.spender)), unused });
          const recently = g.rehearsed && Date.now() - g.rehearsed.at < DAY;
          if (why && !recently) patch = await fire(g, why);
          else if (g.rules.unusedDays && Date.now() - (g.lastUseCheck || 0) > DAY) patch = { lastUseCheck: Date.now() };
        }
        if (patch) await applyPatch(g, patch);
      } catch (e) { console.warn("[philoetius]", g.id, e.message); }
    }
  } finally { busy = false; }
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/philoetius", async () => {
    const d = await store.readJson(FILE, { guards: [] });
    const g = d.guards || [];
    return { armed: g.filter((x) => x.status === "armed").length, fired: d.fired || 0, wallets: new Set(g.filter((x) => x.status === "armed").map((x) => lc(x.wallet))).size,
      exploitList: (await exploits()).map((x) => ({ address: x.address, label: x.label || null, source: x.source || null, at: x.at || null })), sending: sendMode() };
  }, { weight: 1 });
  r.get("/api/philoetius/:wallet", ({ params }) => overview(params.wallet), { weight: 3, perMin: 20 });
  // the typed data to sign for a guard (amount fixed at zero here, and rebuilt again at /arm)
  r.get("/api/philoetius/:wallet/payload", async ({ params, query }) => {
    if (![params.wallet, query.token, query.spender].every((x) => isAddress(String(x || "")))) throw new HttpError(400, "Send the wallet, the token and the spender.");
    const p = await guardPayload(query.kind === "permit2" ? "permit2" : "permit", params.wallet, query.token, query.spender);
    if (!p) throw new HttpError(400, "This token has no permit Troya can use. Revoke it yourself with Revoke now.");
    return p;
  }, { weight: 2, perMin: 30 });
  r.post("/api/philoetius/arm", ({ body }) => arm(body), { weight: 3, perMin: 30 });
  r.post("/api/philoetius/disarm", async ({ req, body }) => {
    const { requireSession } = await import("./auth.mjs");
    const s = requireSession(req);
    let out = null;
    await store.update(FILE, { guards: [] }, (d) => { const g = (d.guards || []).find((x) => x.id === String(body?.id || "") && lc(x.wallet) === lc(s.address)); if (g) { g.status = "disarmed"; g.doneAt = Date.now(); out = g.id; } return d; });
    if (!out) throw new HttpError(404, "No guard of yours with that id.");
    return { id: out, status: "disarmed", note: "Troya will not send it. The signature itself can only ever set that allowance to zero." };
  }, { weight: 1, perMin: 20 });
  setTimeout(() => tick().catch(() => {}), 3 * 60_000).unref?.();
  setInterval(() => tick().catch(() => {}), 10 * 60_000).unref?.();
}

export const _test = { triggerOf, guardTx, guardSigner, revokeTx, setStore: (s) => { store = s; } };
