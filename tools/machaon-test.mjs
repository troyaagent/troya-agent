// Machaon fixture (F102, Xivor70's request, 4 Dec 2026): a synthetic Robinhood Chain wallet with ten outflows, answered by a
// fake fetch (Blockscout, the logs API and the RPC), so anyone can check both sides of the diagnosis without a real drain:
//   A approval drain · B a Permit someone else submitted · C an Approval only inside the taking tx · D a key sweep (2 legs)
//   E the wallet's own move to an address it paid 10 days earlier (2 legs) · F a drain that returns a worthless token
//   G a sale through a known router with ETH back (a trade) · H a self-sent swap, a coin back from a Uniswap v3 pool (a trade)
// then Trident's levels from a sealed-reports file: warn until reviewed, block only with two independent drained wallets.
// Run from the repo root:  node tools/machaon-test.mjs      (no network, no keys; exits 1 on any failure)
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const W = "0x1111111111111111111111111111111111111111";
const A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", R = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const P = "0xcccccccccccccccccccccccccccccccccccccccc", Q = "0xdddddddddddddddddddddddddddddddddddddddd";
const S = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", Z = "0x9999999999999999999999999999999999999999";
const POOL = "0x7777777777777777777777777777777777777777", ROUTER = "0xcaf681a66d020601342297493863e78c959e5cb2", T6 = "0x0000000000000000000000000000000000000a06", T7 = "0x0000000000000000000000000000000000000a07", T8 = "0x0000000000000000000000000000000000000a08", JUNK = "0x0000000000000000000000000000000000000b0b";
const T1 = "0x0000000000000000000000000000000000000a01", T2 = "0x0000000000000000000000000000000000000a02", T3 = "0x0000000000000000000000000000000000000a03", T4 = "0x0000000000000000000000000000000000000a04", T5 = "0x0000000000000000000000000000000000000a05";
const now = Date.now(), H = 3600_000, D = 86400_000;
const iso = (t) => new Date(t).toISOString();
const tt = (hash, token, to, at, block) => ({ transaction_hash: hash, timestamp: iso(at), block_number: block, to: { hash: to }, from: { hash: W }, token: { address_hash: token, symbol: "TK" + token.slice(-1), decimals: "18", exchange_rate: "1" }, total: { value: "5000000000000000000", decimals: "18" } });
const OUT_TOK = [
  tt("0xa1", T1, R, now - 50 * H, 1000),   // A: approval drain (W approved A on chain earlier)
  tt("0xb1", T2, R, now - 40 * H, 2000),   // B: permit submitted by A
  tt("0xc1", T3, Z, now - 30 * H, 3000),   // C: only an Approval inside the taking tx itself
  tt("0xd1", T4, P, now - 5 * H, 5000),    // D: key sweep, token leg
  tt("0xe1", T5, Q, now - 3 * H, 6000),    // E: own move, token leg
  tt("0xf1", T6, R, now - 20 * H, 4000),   // F: drainer returns a worthless token in the same tx: still a wound (approval)
  tt("0xg1", T7, POOL, now - 10 * H, 4500), // G: a sale through a known router, ETH back: a trade, skipped
  tt("0xh1", T8, POOL, now - 8 * H, 4600),  // H: a self-sent swap, an unpriced coin back from a Uniswap v3 pool: a trade, skipped
];
const OUT_TX = [
  { hash: "0xd2", timestamp: iso(now - 4.5 * H), block_number: 5001, value: "1000000000000000000", to: { hash: P }, from: { hash: W }, exchange_rate: "3000" },
  { hash: "0xe2", timestamp: iso(now - 2.8 * H), block_number: 6001, value: "1000000000000000000", to: { hash: Q }, from: { hash: W }, exchange_rate: "3000" },
  { hash: "0xq0", timestamp: iso(now - 10 * D), block_number: 100, value: "1000000000000000", to: { hash: Q }, from: { hash: W }, exchange_rate: "3000" }, // W paid Q 10 days ago
];
const TX = { "0xa1": { from: A, to: T1 }, "0xb1": { from: A, to: T2 }, "0xc1": { from: S, to: T3 }, "0xd1": { from: W, to: T4 }, "0xd2": { from: W, to: P }, "0xe1": { from: W, to: T5 }, "0xe2": { from: W, to: Q },
  "0xa0": { from: W, to: T1 }, "0xb0": { from: A, to: T2 },
  "0xf1": { from: A, to: T6, back: [{ to: { hash: W }, from: { hash: A }, token: { address_hash: JUNK, symbol: "JUNK", decimals: "18" }, total: { value: "1000000000000000000", decimals: "18" } }] },
  "0xf0": { from: W, to: T6 },
  "0xg1": { from: W, to: ROUTER, rate: 3000 },
  "0xh1": { from: W, to: "0x5555555555555555555555555555555555555555", back: [{ to: { hash: W }, from: { hash: POOL }, token: { address_hash: JUNK, symbol: "MEME", decimals: "18" }, total: { value: "9000000000000000000000", decimals: "18" } }] } };
const topic = (a) => "0x" + a.slice(2).padStart(64, "0");
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const big = "0x" + (5n * 10n ** 18n).toString(16).padStart(64, "0");
const LOGS = [
  { address: T1, topics: [APPROVAL, topic(W), topic(A)], data: big, transactionHash: "0xa0", blockNumber: "0x" + (900).toString(16), timeStamp: "0x" + Math.floor((now - 60 * H) / 1000).toString(16) },
  { address: T2, topics: [APPROVAL, topic(W), topic(A)], data: big, transactionHash: "0xb0", blockNumber: "0x" + (1900).toString(16), timeStamp: "0x" + Math.floor((now - 41 * H) / 1000).toString(16) },
  { address: T3, topics: [APPROVAL, topic(W), topic(S)], data: "0x" + "0".repeat(64), transactionHash: "0xc1", blockNumber: "0x" + (3000).toString(16), timeStamp: "0x" + Math.floor((now - 30 * H) / 1000).toString(16) },
  { address: T6, topics: [APPROVAL, topic(W), topic(A)], data: big, transactionHash: "0xf0", blockNumber: "0x" + (3500).toString(16), timeStamp: "0x" + Math.floor((now - 22 * H) / 1000).toString(16) },
];
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (init.method === "POST" || /eth_getCode/.test(String(init.body || ""))) {
    let b = {}; try { b = JSON.parse(init.body); } catch {}
    const one = (q) => ({ jsonrpc: "2.0", id: q.id, result: q.method === "eth_getCode" ? "0x" : q.method === "eth_chainId" ? "0x1237" : q.method === "eth_blockNumber" ? "0x1000"
      : q.method === "eth_call" && String(q.params?.[0]?.to || "").toLowerCase() === POOL ? "0x0000000000000000000000001f7d7550b1b028f7571e69a784071f0205fd2efa" : "0x" });
    return json(Array.isArray(b) ? b.map(one) : one(b));
  }
  if (/module=logs/.test(u)) { const q = new URL(u).searchParams; return json({ result: q.get("topic0") === APPROVAL ? LOGS : [] }); }
  const m = /api\/v2(\/[^?]*)(\?.*)?$/.exec(u); if (!m) return json({});
  const path = m[1], qs = new URLSearchParams(m[2] || "");
  if (path === `/addresses/${W}/token-transfers`) return json({ items: qs.get("filter") === "from" ? OUT_TOK : (qs.get("token") ? [{ to: { hash: W } }] : []), next_page_params: null });
  if (path === `/addresses/${W}/transactions`) return json({ items: qs.get("filter") === "from" ? OUT_TX : [], next_page_params: null });
  if (path === `/addresses/${W}/internal-transactions`) return json({ items: [{ transaction_hash: "0xg1", value: "2000000000000000000" }], next_page_params: null });
  const t = /^\/transactions\/(0x\w+)$/.exec(path); if (t && TX[t[1]]) return json({ from: { hash: TX[t[1]].from }, to: { hash: TX[t[1]].to }, token_transfers: TX[t[1]].back || [], exchange_rate: String(TX[t[1]].rate || 3000) });
  return new Response("{}", { status: 404 });
};
process.env.BLOCKSCOUT_API_KEY = "";
const m = await import(new URL("../server/machaon.mjs", import.meta.url));
const v = await m.diagnose(W, { days: 7 });
const want = { "0xa1": "approval", "0xb1": "signature", "0xc1": "signature", "0xd1": "key", "0xd2": "key", "0xe1": "sent", "0xe2": "sent", "0xf1": "approval" };
const seen = new Set(v.timeline.map((x) => x.tx));
for (const h of ["0xg1", "0xh1"]) { if (seen.has(h)) { console.log("BAD", h, "a trade was counted as a wound"); process.exitCode = 1; } else console.log("ok ", h, "trade skipped"); }
if (!seen.has("0xf1")) { console.log("BAD 0xf1 hidden by a worthless return"); process.exitCode = 1; }
let bad = 0;
for (const x of v.timeline) { const ok = want[x.tx] === x.how; if (!ok) bad++; console.log(ok ? "ok " : "BAD", x.tx, x.how, "(want " + want[x.tx] + ")", x.permission ? JSON.stringify({ k: x.permission.kind, tx: x.permission.tx, by: x.permission.submittedBy && x.permission.submittedBy.slice(0, 6) }) : "", x.tie ? x.tie.kind : ""); }
console.log("verdict", v.verdict, "ask", v.ask);
console.log("attackers", v.attackers.map((a) => a.address.slice(0, 6) + ":" + a.roles.join("+")).join(" | "));
console.log(bad || process.exitCode ? `diagnosis: FAILED ${bad}` : "diagnosis: all pass");
if (bad) process.exitCode = 1;

// ---------- Trident levels ----------
{
const { writeFileSync } = await import("node:fs");
const dir = mkdtempSync(join(tmpdir(), "machaon-"));
const X = "0x1111111111111111111111111111111111111111", Y = "0x2222222222222222222222222222222222222222", Z = "0x3333333333333333333333333333333333333333", C = "0x4444444444444444444444444444444444444444";
const victims = { v1: { funder: "f1", ageDays: 30, lossUsd: 100 }, v2: { funder: "f2", ageDays: 40, lossUsd: 60 }, v3: { funder: "f1", ageDays: 30, lossUsd: 80 }, v4: { funder: "f4", ageDays: 1, lossUsd: 500 } };
writeFileSync(dir + "/machaon-reports.json", JSON.stringify({ reports: 4, victims, addresses: {
  [X]: { wallets: ["v1", "v2"], moved: ["v1", "v2"] },                          // two independent, not reviewed → warn
  [Y]: { wallets: ["v1", "v3"], moved: ["v1", "v3"], reviewed: true },          // reviewed, but one funder (sybil) → warn
  [Z]: { wallets: ["v1", "v2"], moved: ["v1", "v2"], reviewed: true, reply: { text: "This is my exchange deposit" } },   // reviewed + independent → block
  [C]: { wallets: ["v1", "v2"], moved: ["v1", "v2"], reviewed: true, cleared: true },   // cleared → nothing
} }));
const { initStore } = await import(new URL("../server/store.mjs", import.meta.url));
const store = await initStore(dir);
await m.register({ get() {}, post() {} }, { store });
const want = { [X]: "warn", [Y]: "warn", [Z]: "block", [C]: null };
let bad2 = 0;
for (const [a, w] of Object.entries(want)) { const f = await m.flagged(a); const got = f ? f.level : null; if (got !== w) bad2++; console.log(got === w ? "ok " : "BAD", a.slice(0, 6), got, f ? `ind=${f.independentMovers} reviewed=${f.reviewed} reply=${f.reply?.text || ""}` : ""); }
console.log(bad2 ? "trident: FAILED" : "trident: all pass");
process.exit(process.exitCode || bad2 ? 1 : 0);
}
