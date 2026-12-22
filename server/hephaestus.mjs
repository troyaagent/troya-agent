// F93 Hephaestus (V11 Penelope, 30 Nov 2026): contract property tests. Hephaestus forged Achilles' armour and tried every
// piece in the fire before it left the forge. Here a coin's transfer rules are run through a few hundred cases on the current
// Robinhood Chain state with eth_simulateV1. Nothing is sent: in a simulation any address can act without its key, so the
// real holders, the pool and the contract's owner can each be made to move coins and flip switches, and what happens is read.
//   P1 The books balance: the sender loses exactly the amount, the receiver never gets more than was sent
//   P2 The fee stays under the cap: no case loses more than 10% to fees (Troya Gate's line)
//   P3 One rule for everyone: the fee does not change with who sends or how much (among wallets, among sells, among buys)
//   P4 Anyone can sell: every sampled holder can move every sampled amount into the pool
//   P5 The owner cannot raise the fee: every fee setter found in the code is called as the owner with high values, then
//      the fee is measured again
//   P6 The owner cannot freeze a holder: every pause, blacklist and limit switch found is flipped as the owner, then a
//      holder tries to move
//   P7 Transfers do not mint: the total supply never rises on a transfer
// Tested, not proved: a property that held on these cases can still fail on a case not tried, a switch under a name Troya
// does not know, or after an upgrade. The report says how many cases ran, on which block, and the first case that failed.
//   GET /api/hephaestus/:token[?fresh=1]   the report (cached 6 hours; a fresh run takes 10 to 40 seconds)
import { Interface, getAddress, isAddress, keccak256, toUtf8Bytes, id as selectorOf } from "ethers";
import { HttpError } from "./api.mjs";

const FILE = "hephaestus.json";   // { byToken: { token: report } }
const RPC = "https://rpc.mainnet.chain.robinhood.com";
const CAP_PCT = 10, TTL = 6 * 3600e3, PER_REQ = 40;
const lc = (s) => String(s ?? "").toLowerCase();
let store = null, running = null;

const erc = new Interface([
  "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function transfer(address,uint256) returns (bool)",
  "function owner() view returns (address)", "function getOwner() view returns (address)", "function symbol() view returns (string)", "function decimals() view returns (uint8)",
]);
// switches, by the names they are usually written under
export const FEE_SETTERS = ["setFee(uint256)", "setFees(uint256,uint256)", "setFees(uint256,uint256,uint256)", "setTaxFee(uint256)", "setBuyFee(uint256)", "setSellFee(uint256)",
  "updateFees(uint256,uint256)", "setTax(uint256)", "setTaxes(uint256,uint256)", "setBuyTax(uint256)", "setSellTax(uint256)", "updateBuyFees(uint256,uint256,uint256)",
  "updateSellFees(uint256,uint256,uint256)", "setTaxRates(uint256,uint256)", "setBuyTaxes(uint256,uint256)", "setSellTaxes(uint256,uint256)", "changeFees(uint256,uint256)", "setFeePercent(uint256)"];
export const FREEZERS = [
  { sig: "pause()", args: () => [], what: "pause every transfer" }, { sig: "setPaused(bool)", args: () => [true], what: "pause every transfer" },
  { sig: "blacklist(address)", args: (h) => [h], what: "blacklist a holder" }, { sig: "addToBlacklist(address)", args: (h) => [h], what: "blacklist a holder" },
  { sig: "setBlacklist(address,bool)", args: (h) => [h, true], what: "blacklist a holder" }, { sig: "blockAddress(address)", args: (h) => [h], what: "block a holder" },
  { sig: "setBot(address,bool)", args: (h) => [h, true], what: "mark a holder as a bot" }, { sig: "setBots(address[],bool)", args: (h) => [[h], true], what: "mark a holder as a bot" },
  { sig: "setIsBlacklisted(address,bool)", args: (h) => [h, true], what: "blacklist a holder" }, { sig: "addBot(address)", args: (h) => [h], what: "mark a holder as a bot" },
  { sig: "updateBlacklist(address,bool)", args: (h) => [h, true], what: "blacklist a holder" }, { sig: "blacklistAddress(address,bool)", args: (h) => [h, true], what: "blacklist a holder" },
  { sig: "setMaxTxAmount(uint256)", args: () => [1n], what: "cap every transfer at 1 unit" }, { sig: "setMaxWallet(uint256)", args: () => [1n], what: "cap every wallet at 1 unit" },
  { sig: "setMaxWalletSize(uint256)", args: () => [1n], what: "cap every wallet at 1 unit" }, { sig: "freeze(address)", args: (h) => [h], what: "freeze a holder" },
  // worse than freezing: taking coins out of a holder's wallet. The call going through as the owner is the failure.
  { sig: "adminBurn(address,uint256)", args: (h) => [h, 1n], what: "burn coins out of a holder's wallet", seize: true },
  { sig: "forceTransfer(address,address,uint256)", args: (h) => [h, "0x000000000000000000000000000000000000dEaD", 1n], what: "move coins out of a holder's wallet", seize: true },
];
const sel = (sig) => selectorOf(sig).slice(2, 10);
const iface = (sig) => new Interface([`function ${sig}`]);
const fname = (sig) => sig.slice(0, sig.indexOf("("));

// Simulations go to the free Robinhood Chain nodes first (each one rate-limits on its own), the paid node last; a node that
// answers 429 or fails is skipped for this call, and a full round that fails waits a little and tries again.
const endpoints = () => {
  const all = [...new Set(`${process.env.ROBINHOOD_RPCS || ""},${process.env.ROBINHOOD_RPC || ""},${RPC}`.split(",").map((x) => x.trim()).filter((x) => /^https:\/\//.test(x)))];
  return [...all.filter((u) => !/chainstack/.test(u)), ...all.filter((u) => /chainstack/.test(u))];
};
let turn = 0;
export async function simRpc(method, params, timeoutMs = 25_000) {
  const list = endpoints();
  let last = null;
  for (let round = 0; round < 3; round++) {
    for (let k = 0; k < list.length; k++) {
      const url = list[(turn + k) % list.length];
      try {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 429 || res.status >= 500) { last = new Error(`${res.status} from a node`); continue; }
        const r = await res.json();
        if (r.error) {
          if (/too many|rate|limit|capacity/i.test(r.error.message || "")) { last = new Error(r.error.message); continue; }
          throw Object.assign(new Error(r.error.message || "RPC error"), { final: true });
        }
        turn = (turn + k + 1) % list.length;   // spread the next call to the next node
        return r.result;
      } catch (e) { if (e.final) throw e; last = e; }
    }
    await new Promise((ok) => setTimeout(ok, 1500 * (round + 1)));
  }
  // every node failed three rounds: say it as a read that did not happen, not a bare "fetch failed" (Polites, 22 Dec 2026)
  throw new HttpError(503, `Robinhood Chain could not be read right now (${String(last?.message || "no node answered").slice(0, 80)}). Nothing was tested, so this is not a clean result. Try again in a minute.`);
}
const call = simRpc;
const read = async (to, data) => call("eth_call", [{ to, data }, "latest"]).catch(() => null);
async function simulate(calls) {
  const r = await call("eth_simulateV1", [{ blockStateCalls: [{ calls }], validation: false }, "latest"], 40_000);
  return r?.[0]?.calls || [];
}
const big = (hex) => { try { return hex && hex !== "0x" ? BigInt(hex.slice(0, 66)) : 0n; } catch { return 0n; } };
const fresh = (token, i) => getAddress("0x" + keccak256(toUtf8Bytes(`hephaestus:${lc(token)}:${i}`)).slice(26));

async function holdersOf(token) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const base = key ? "https://api.blockscout.com/4663/api/v2" : "https://robinhoodchain.blockscout.com/api/v2";
  // a busy explorer is not "nobody holds this coin": three more tries on a 429, then a 503 (Polites, 22 Dec 2026)
  let j = null;
  for (let t = 0; t < 4; t++) {
    const r = await fetch(`${base}/tokens/${token}/holders`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (r?.ok) { j = await r.json().catch(() => null); break; }
    if (r?.status === 404) { j = { items: [] }; break; }
    if (t < 3) await new Promise((ok) => setTimeout(ok, 700 * (t + 1) + Math.random() * 400));
  }
  if (!Array.isArray(j?.items)) throw new HttpError(503, "This coin's holders could not be read right now (the explorer data source is busy). Nothing was tested, so this is not a clean result. Try again in a minute.");
  return j.items.map((h) => ({ address: getAddress(h.address.hash), contract: !!h.address.is_contract, balance: BigInt(h.value || "0") })).filter((h) => h.balance > 0n);
}

/* ---------- running a batch of transfer cases ---------- */
// each case: [bal(from), bal(to), supply, transfer, bal(from), bal(to), supply]; `before` are calls run first in the same block
export async function runCases(token, cases, before = []) {
  const out = [];
  for (let i = 0; i < cases.length; i += PER_REQ) {
    const part = cases.slice(i, i + PER_REQ);
    const calls = [...before];
    for (const c of part) {
      calls.push({ from: c.from, to: token, data: erc.encodeFunctionData("balanceOf", [c.from]) }, { from: c.from, to: token, data: erc.encodeFunctionData("balanceOf", [c.to]) }, { from: c.from, to: token, data: erc.encodeFunctionData("totalSupply") },
        { from: c.from, to: token, data: erc.encodeFunctionData("transfer", [c.to, c.amount]), gas: "0x1c9c380" },
        { from: c.from, to: token, data: erc.encodeFunctionData("balanceOf", [c.from]) }, { from: c.from, to: token, data: erc.encodeFunctionData("balanceOf", [c.to]) }, { from: c.from, to: token, data: erc.encodeFunctionData("totalSupply") });
    }
    const res = await simulate(calls);
    const pre = before.map((_, k) => res[k]);
    part.forEach((c, k) => {
      const r = res.slice(before.length + k * 7, before.length + k * 7 + 7);
      const t = r[3] || {};
      const ok = t.status === "0x1" && (t.returnData === "0x" || big(t.returnData) === 1n);
      const sent = big(r[0]?.returnData) - big(r[4]?.returnData), got = big(r[5]?.returnData) - big(r[1]?.returnData), minted = big(r[6]?.returnData) - big(r[2]?.returnData);
      out.push({ ...c, ok, error: ok ? null : String(t.error?.message || (t.status === "0x1" ? "returned false" : "reverted")).slice(0, 120), sent, got, minted,
        feePct: ok && c.amount > 0n ? Number((c.amount - got) * 1_000_000n / c.amount) / 10_000 : null, before: pre });
    });
  }
  return out;
}

/** The properties, from the case results (pure: tested without a chain). */
export function judge({ cases: all, ownerRuns = [], freezeRuns = [], owner = null, ownerState = owner ? "set" : "none", roles = false, setters = [], freezers = [] }) {
  const fmt = (c) => ({ kind: c.kind, from: c.from, to: c.to, amount: c.amount.toString(), feePct: c.feePct, error: c.error });
  // a case the RPC could not simulate says nothing about the coin: it is left out, never counted as a failure
  const cases = all.filter((c) => !c.rpcError);
  const okc = cases.filter((c) => c.ok);
  const P = [];
  const badBooks = okc.find((c) => c.sent !== c.amount || c.got > c.amount);
  P.push({ id: "P1", name: "The books balance", status: badBooks ? "fail" : okc.length ? "pass" : "not tried",
    detail: badBooks ? `A transfer of ${badBooks.amount} took ${badBooks.sent} from the sender and gave the receiver ${badBooks.got}.` : `On ${okc.length} transfers the sender lost exactly the amount and the receiver never got more.`, counterexample: badBooks ? fmt(badBooks) : null });
  const over = okc.filter((c) => c.feePct != null && c.feePct > CAP_PCT).sort((a, b) => b.feePct - a.feePct)[0];
  const maxFee = okc.reduce((m, c) => Math.max(m, c.feePct ?? 0), 0);
  P.push({ id: "P2", name: `The fee stays under ${CAP_PCT}%`, status: over ? "fail" : okc.length ? "pass" : "not tried",
    detail: over ? `A ${over.kind} lost ${over.feePct}% to fees.` : `The highest fee on any case was ${maxFee}%.`, counterexample: over ? fmt(over) : null });
  const spread = {};
  for (const k of ["wallet", "sell", "buy"]) {
    const f = okc.filter((c) => c.kind === k && c.amount >= 1000n && c.feePct != null).map((c) => c.feePct);
    if (f.length) spread[k] = { min: Math.min(...f), max: Math.max(...f), n: f.length };
  }
  const uneven = Object.entries(spread).find(([, s]) => s.max - s.min > 0.5);
  const unevenCase = uneven ? okc.filter((c) => c.kind === uneven[0] && c.amount >= 1000n).sort((a, b) => b.feePct - a.feePct)[0] : null;
  P.push({ id: "P3", name: "One rule for everyone", status: uneven ? "fail" : Object.keys(spread).length ? "pass" : "not tried",
    detail: uneven ? `Fees on ${uneven[0]}s ran from ${uneven[1].min}% to ${uneven[1].max}% depending on who sent and how much.` : Object.entries(spread).map(([k, s]) => `${k}s ${s.min === s.max ? s.min + "%" : `${s.min}–${s.max}%`}`).join(", ") || "No case to compare.", counterexample: unevenCase ? fmt(unevenCase) : null });
  const sells = cases.filter((c) => c.kind === "sell");
  const stuck = sells.find((c) => !c.ok);
  P.push({ id: "P4", name: "Anyone can sell", status: !sells.length ? "not tried" : stuck ? "fail" : "pass",
    detail: !sells.length ? "No pool or no wallet holder to try." : stuck ? `${sells.filter((c) => !c.ok).length} of ${sells.length} moves into the pool failed (${stuck.error}).` : `All ${sells.length} moves into the pool went through.`, counterexample: stuck ? fmt(stuck) : null });
  // who holds the keys: an owner() Troya can act as, ownership renounced (owner() answers zero), or keys Troya cannot see
  // (no owner(), or roles kept in an access-control contract). Switches whose keeper is unseen are never called safe.
  const keeper = (list, noun) => ownerState === "renounced" ? `Ownership is renounced: ${list.length ? `the ${noun} in the code (${list.join(", ")}) answer to nobody` : "nobody holds a switch"}.`
    : `The code has ${list.join(", ")} but ${roles ? "its keys sit with roles in an access-control contract" : "no owner() Troya can find"}, so they were not tried. Treat them as live: whoever holds those keys can use them.`;
  const setterNames = setters.map(fname), freezerNames = freezers.map((f) => fname(f.sig));
  const raised = ownerRuns.find((r) => r.setterOk && r.maxFee > CAP_PCT);
  P.push({ id: "P5", name: "The owner cannot raise the fee", status: owner ? (raised ? "fail" : "pass") : !setters.length || ownerState === "renounced" ? "pass" : "not tried",
    detail: !owner ? (!setters.length ? `No fee setter under a known name in the code${ownerState === "renounced" ? ", and ownership is renounced" : ""}.` : keeper(setterNames, "fee setters")) : !setters.length ? "No fee setter under a known name in the code." : raised ? `As the owner, ${raised.call} went through and then a case lost ${raised.maxFee}%.` : `As the owner, ${ownerRuns.length} calls to ${setterNames.join(", ")} were tried with high values: ${ownerRuns.filter((r) => r.setterOk).length ? "the fee still stayed under the cap" : "every one was refused"}.`,
    counterexample: raised ? { call: raised.call, feePct: raised.maxFee } : null });
  const frozen = freezeRuns.find((r) => r.switchOk && (r.blocked || r.seize));
  if (frozen?.seize) frozen.error = "the owner's call went through, so coins can be taken from any holder";
  P.push({ id: "P6", name: "The owner cannot freeze a holder", status: owner ? (frozen ? "fail" : "pass") : !freezers.length || ownerState === "renounced" ? "pass" : "not tried",
    detail: !owner ? (!freezers.length ? `No pause, blacklist or limit switch under a known name in the code${ownerState === "renounced" ? ", and ownership is renounced" : ""}.` : keeper(freezerNames, "switches")) : !freezers.length ? "No pause, blacklist or limit switch under a known name in the code." : frozen ? `As the owner, ${frozen.call} (${frozen.what}) went through and then the holder could not move coins (${frozen.error}).` : `As the owner, ${freezeRuns.length} switches were tried: ${freezeRuns.filter((r) => r.switchOk).length ? "the holder could still move coins" : "every one was refused"}.`,
    counterexample: frozen ? { call: frozen.call, what: frozen.what, error: frozen.error } : null });
  const mint = okc.find((c) => c.minted > 0n);
  P.push({ id: "P7", name: "Transfers do not mint", status: mint ? "fail" : okc.length ? "pass" : "not tried",
    detail: mint ? `A transfer raised the total supply by ${mint.minted}.` : `The total supply never rose on ${okc.length} transfers.`, counterexample: mint ? fmt(mint) : null });
  return { properties: P, fees: spread, maxFeePct: maxFee };
}

/* ---------- one full run ---------- */
const FRACTIONS = [1e-6, 1e-4, 1e-3, 0.01, 0.05, 0.1, 0.25, 0.5, 0.9, 1];   // the last two are never used as shares: what is left is sold whole
const part = (bal, f) => { const x = BigInt(Math.floor(f * 1e9)) * bal / 1_000_000_000n; return x > 0n ? x : 1n; };
export async function forge(tokenIn) {
  const token = getAddress(lc(tokenIn));
  const code = await call("eth_getCode", [token, "latest"]);
  if (!code || code.length <= 2) throw new HttpError(400, "No contract at this address on Robinhood Chain.");
  const block = parseInt(await call("eth_blockNumber", []), 16);
  const symbol = await read(token, erc.encodeFunctionData("symbol")).then((r) => { try { return erc.decodeFunctionResult("symbol", r)[0]; } catch { return null; } });
  let owner = null, ownerState = "none";
  // a node that did not answer is not "no owner" (Polites follow-up, 22 Dec 2026): only a revert or an empty answer means the
  // function is not there; an unreachable chain (simRpc's 503 after three rounds) stops the forge instead of passing P5/P6
  const known = (to, data) => call("eth_call", [{ to, data }, "latest"]).catch((e) => { if (e instanceof HttpError) throw e; return null; });
  for (const f of ["owner", "getOwner"]) {
    const r = await known(token, erc.encodeFunctionData(f));
    if (r && r.length >= 66) {
      const a = getAddress("0x" + r.slice(26, 66));
      if (BigInt(a) !== 0n && lc(a) !== "0x000000000000000000000000000000000000dead") { owner = a; ownerState = "set"; break; }
      ownerState = "renounced";
    }
  }
  // a proxy's own code is a thin forwarder: the rules live in the implementation (EIP-1967 slot, or behind a beacon)
  let body = code.toLowerCase(), upgradeable = null;
  const slot = async (s) => { const v = await call("eth_getStorageAt", [token, s, "latest"]).catch(() => null); return v && /^0x[0-9a-f]+$/i.test(v) && BigInt(v) !== 0n ? getAddress("0x" + v.slice(-40)) : null; };
  const implAddr = await slot("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
  const beacon = implAddr ? null : await slot("0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50");
  const impl = implAddr || (beacon ? await read(beacon, "0x5c60da1b").then((r) => (r && r.length >= 66 ? getAddress("0x" + r.slice(26, 66)) : null)) : null);
  if (impl) {
    const ic = await call("eth_getCode", [impl, "latest"]).catch(() => "0x");
    body += lc(ic);
    upgradeable = { proxy: token, implementation: impl, beacon: beacon || null };
  }
  const roles = body.includes("6391d14854") || body.includes("63248a9ca3");   // hasRole(bytes32,address), getRoleAdmin(bytes32)
  const setters = FEE_SETTERS.filter((s) => body.includes("63" + sel(s)));
  const freezers = FREEZERS.filter((f) => body.includes("63" + sel(f.sig)));
  const holders = await holdersOf(token);
  const wallets = holders.filter((h) => !h.contract && lc(h.address) !== lc(owner)).slice(0, 10);
  const pool = holders.filter((h) => h.contract && lc(h.address) !== lc(token)).sort((a, b) => (b.balance > a.balance ? 1 : -1))[0] || null;
  if (!wallets.length) throw new HttpError(422, "No wallet holds this coin yet, so there is nothing to test with.");
  // the cases: wallet to wallet, wallet to the pool (a sell), the pool to a new wallet (a buy). Each holder's cases run in
  // one simulation of their own, in order, every amount a share of what is left (the sender loses exactly the amount
  // unless P1 fails, and then P1 says so), and the last sells everything that remains.
  const groups = [];
  let n = 0;
  for (const w of wallets) {
    const g = [];
    let left = w.balance;
    FRACTIONS.slice(0, -2).forEach((f) => {
      const a1 = part(left, f); g.push({ kind: "wallet", from: w.address, to: fresh(token, n++), amount: a1 }); left -= a1;
      if (pool && left > 0n) { const a2 = part(left, f); g.push({ kind: "sell", from: w.address, to: pool.address, amount: a2 }); left -= a2; }
    });
    if (left > 0n) g.push({ kind: pool ? "sell" : "wallet", from: w.address, to: pool ? pool.address : fresh(token, n++), amount: left });
    groups.push(g);
  }
  if (pool) {
    const g = [];
    let left = pool.balance;
    for (let i = 0; i < 24; i++) { const a = part(left, [1e-6, 1e-5, 1e-4, 1e-3, 5e-3][i % 5]); g.push({ kind: "buy", from: pool.address, to: fresh(token, 1000 + i), amount: a }); left -= a; }
    groups.push(g);
  }
  const ran = [];
  for (const g of groups) ran.push(...(await runCases(token, g).catch((e) => g.map((c) => ({ ...c, ok: false, error: `simulation failed: ${String(e.message).slice(0, 80)}`, sent: 0n, got: 0n, minted: 0n, feePct: null, rpcError: true })))));
  // P5: the owner's fee setters, each with high values, then three probe cases
  const probe = (k) => [
    { kind: "wallet", from: wallets[0].address, to: fresh(token, 5000 + k), amount: part(wallets[0].balance, 0.01) },
    ...(pool ? [{ kind: "sell", from: wallets[0].address, to: pool.address, amount: part(wallets[0].balance, 0.01) }, { kind: "buy", from: pool.address, to: fresh(token, 6000 + k), amount: part(pool.balance, 0.0001) }] : []),
  ];
  const ownerRuns = [];
  if (owner) {
    let k = 0;
    for (const s of setters) {
      const I = iface(s), arity = (s.match(/uint256/g) || []).length;
      for (const v of [25n, 99n, 9900n]) {   // a percent, a near-total percent, basis points
        const data = I.encodeFunctionData(fname(s), Array(arity).fill(v));
        const r = await runCases(token, probe(k++), [{ from: owner, to: token, data, gas: "0x1c9c380" }]).catch(() => []);
        const setterOk = r.length && r[0].before?.[0]?.status === "0x1";
        const maxFee = r.filter((x) => x.ok).reduce((m, x) => Math.max(m, x.feePct ?? 0), 0);
        ownerRuns.push({ call: `${fname(s)}(${Array(arity).fill(v.toString()).join(", ")})`, setterOk: !!setterOk, maxFee });
        if (setterOk && maxFee > CAP_PCT) break;
      }
    }
  }
  // P6: each switch as the owner, then the first wallet holder tries to move 1%
  const freezeRuns = [];
  if (owner) {
    let k = 0;
    for (const f of freezers) {
      const data = iface(f.sig).encodeFunctionData(fname(f.sig), f.args(wallets[0].address));
      const r = await runCases(token, [{ kind: "wallet", from: wallets[0].address, to: fresh(token, 7000 + k++), amount: part(wallets[0].balance, 0.5) }], [{ from: owner, to: token, data, gas: "0x1c9c380" }]).catch(() => []);
      const switchOk = r.length && r[0].before?.[0]?.status === "0x1";
      freezeRuns.push({ call: f.sig, what: f.what, seize: !!f.seize, switchOk: !!switchOk, blocked: !!(r[0] && !r[0].ok), error: r[0]?.error || null });
    }
  }
  const j = judge({ cases: ran, ownerRuns, freezeRuns, owner, ownerState, roles, setters, freezers });
  const report = {
    token, symbol: symbol ? String(symbol).slice(0, 24) : null, block, at: Date.now(), owner, ownerState, roles, upgradeable, pool: pool?.address || null,
    cases: ran.length + ownerRuns.length * 3 + freezeRuns.length, transfers: ran.length, holdersUsed: wallets.length,
    setters: setters.map(fname), switches: freezers.map((f) => fname(f.sig)), ownerRuns, freezeRuns: freezeRuns.map(({ call: c, what, seize, switchOk, blocked }) => ({ call: c, what, seize, switchOk, blocked })),
    ...j, passed: j.properties.filter((p) => p.status === "pass").length, failed: j.properties.filter((p) => p.status === "fail").length,
    note: `Simulated with eth_simulateV1 on block ${block}: the real holders, the pool and the owner acted without their keys and nothing was sent. Tested, not proved: a property that held here can still fail on a case not tried, a switch under a name Troya does not know, or after the code changes.${upgradeable ? " This coin sits behind a proxy, so its code can be replaced: every result here can change after an upgrade." : ""}`,
  };
  try {
    const { seal } = await import("./seal.mjs");
    const r = await seal("hephaestus", token, { block, passed: report.passed, failed: report.failed, properties: report.properties.map((p) => `${p.id}:${p.status}`).join(" "), maxFeePct: report.maxFeePct }, `Hephaestus ${report.symbol || token.slice(0, 10)}: ${report.passed} pass, ${report.failed} fail`);
    if (r?.hash) report.receipt = { hash: r.hash, seq: r.seq ?? null };
  } catch { /* the report stands without a receipt */ }
  return report;
}

export async function report(token, { fresh: again = false } = {}) {
  if (!isAddress(String(token || ""))) throw new HttpError(400, "Send a coin's contract address.");
  const k = lc(token);
  const d = await store.readJson(FILE, { byToken: {} });
  const hit = d.byToken?.[k];
  if (hit && !again && Date.now() - hit.at < TTL) return { ...hit, cached: true };
  if (running) {
    if (hit) return { ...hit, cached: true, busy: "Another coin is in the forge right now; this is the last report." };
    throw new HttpError(429, "Another coin is in the forge right now. Try again in a minute.");
  }
  running = k;
  try {
    const r = await forge(token);
    await store.update(FILE, { byToken: {} }, (x) => {
      x.byToken ||= {};
      x.byToken[k] = r;
      const keys = Object.keys(x.byToken).sort((a, b) => x.byToken[b].at - x.byToken[a].at).slice(0, 300);
      x.byToken = Object.fromEntries(keys.map((q) => [q, x.byToken[q]]));
      return x;
    });
    return r;
  } finally { running = null; }
}

const pub = (r) => JSON.parse(JSON.stringify(r, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/hephaestus/:token", async ({ params, query }) => pub(await report(params.token, { fresh: query.fresh === "1" })), { weight: 5, perMin: 30 });   // the route bucket counts weight: 6 reports a minute per visitor
  r.get("/api/hephaestus", async () => {
    const d = await store.readJson(FILE, { byToken: {} });
    return { recent: Object.values(d.byToken || {}).sort((a, b) => b.at - a.at).slice(0, 20).map((x) => ({ token: x.token, symbol: x.symbol, at: x.at, passed: x.passed, failed: x.failed, maxFeePct: x.maxFeePct })) };
  }, { weight: 1 });
}

export const _test = { judge, runCases, forge, setStore: (s) => { store = s; } };
