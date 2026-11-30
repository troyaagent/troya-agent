// F96 Alcinous (V11 Penelope, idea by TSUdefi in the Telegram group, 30 Nov 2026): a multisender for airdrops. Alcinous,
// king of the Phaeacians, sent Odysseus home loaded with gifts from every lord of his island, one ship, every gift aboard.
//
// The send itself never touches Troya: it goes from the holder's own wallet through Uniswap's Permit2 (already on Robinhood
// Chain, 0x0000…78BA3), in a batch: the wallet approves the coin to Permit2 for the exact total, gives itself a Permit2
// allowance for that total that expires in an hour, and calls Permit2.transferFrom with up to 150 transfers per transaction.
// No new contract, nothing held, and nobody else can use the allowance (tested on a fork: a stranger's call reverts).
//
// What Troya adds is the list. POST /api/alcinous/screen reads every recipient before anyone pays gas:
//   · dropped: not an address, the zero or dead address, the coin itself, the sender, a pool, router, curve or hook
//     (coins sent there are lost to liquidity), a wallet Blockscout marks as a scam, a duplicate (merged into one row)
//   · flagged (left out unless the sender keeps them): wallets that first got their ETH from the same address as two or more
//     others in the list, or in the same funding transaction: the usual shape of a bot or bundler farm
// Open to wallets that hold 1,000,000 $TROYA or more (holders.mjs, the same balance the other holder perks read).
import { getAddress, isAddress } from "ethers";
import { HttpError } from "./api.mjs";

const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const MAX_ROWS = 500, PER_TX = 150, CLUSTER_MIN = 3;
const FUNDERS = "alcinous-funders.json";
const DEAD = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);
const NOT_A_WALLET = /pool|router|curve|hook|manager|pair|factory|vault|escrow|bridge|settler|permit2/i;
const lc = (s) => String(s || "").toLowerCase();
let store = null, funders = null;

const bsBase = () => (process.env.BLOCKSCOUT_API_KEY ? "https://api.blockscout.com/4663/api" : "https://robinhoodchain.blockscout.com/api");
const bsHead = () => (process.env.BLOCKSCOUT_API_KEY ? { authorization: `Bearer ${process.env.BLOCKSCOUT_API_KEY}` } : {});
async function bsv2(path) {
  const base = process.env.BLOCKSCOUT_API_KEY ? "https://api.blockscout.com/4663/api/v2" : "https://robinhoodchain.blockscout.com/api/v2";
  const r = await fetch(base + path, { headers: bsHead(), signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Blockscout ${r.status}`);
  return r.json();
}
async function etherscanStyle(params) {
  const r = await fetch(`${bsBase()}?${new URLSearchParams(params)}`, { headers: bsHead(), signal: AbortSignal.timeout(15_000) }).then((x) => x.json());
  return Array.isArray(r?.result) ? r.result : [];
}

// where a wallet's first ETH came from: a direct transfer (the sender), or a contract call (the funding transaction), or
// nothing known (a bridge deposit, or no history). Cached for good: a wallet's first funding never changes.
async function funderOf(a) {
  funders ||= (store ? await store.readJson(FUNDERS, {}).catch(() => ({})) : {});
  if (funders[a] !== undefined) return funders[a];
  let r = null;
  const txs = await etherscanStyle({ module: "account", action: "txlist", address: a, sort: "asc", page: "1", offset: "5" }).catch(() => null);
  const direct = (txs || []).find((t) => lc(t.to) === a && BigInt(t.value || 0) > 0n);
  if (direct) r = { by: lc(direct.from), tx: direct.hash, block: Number(direct.blockNumber) };
  else {
    const internal = await etherscanStyle({ module: "account", action: "txlistinternal", address: a, sort: "asc", page: "1", offset: "3" }).catch(() => null);
    const first = (internal || []).find((t) => lc(t.to) === a && BigInt(t.value || 0) > 0n);
    if (first) r = { by: null, tx: first.hash || first.transactionHash, via: lc(first.from), block: Number(first.blockNumber) };
  }
  if (txs) funders[a] = r;   // only cache an answer that was read, not a failed read
  return r;
}

async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } })); return out; }

export async function screen({ token, from, rows }) {
  if (!isAddress(String(token || ""))) throw new HttpError(400, "token must be the coin's address on Robinhood Chain.");
  if (!isAddress(String(from || ""))) throw new HttpError(400, "from must be the wallet that sends.");
  const T = getAddress(lc(token)), F = getAddress(lc(from));
  const holder = await (await import("./holders.mjs")).holderOf(F).catch(() => null);
  if (!holder?.holder) throw new HttpError(403, `Alcinous is for wallets holding ${Number(holder?.min || 1_000_000).toLocaleString("en-US")} $TROYA or more (staked counts). This wallet holds ${Math.floor(Number(holder?.balance || 0)).toLocaleString("en-US")}.`);
  const list = Array.isArray(rows) ? rows.slice(0, MAX_ROWS + 1) : [];
  if (!list.length) throw new HttpError(400, "Paste at least one recipient.");
  if (list.length > MAX_ROWS) throw new HttpError(400, `At most ${MAX_ROWS} recipients per list. Split it in two.`);

  // 1. shape: valid, not special, merged duplicates (amounts as decimal strings, added as numbers only for display)
  const merged = new Map(), out = [];
  for (const [i, r] of list.entries()) {
    const raw = String(r?.to || "").trim(), amount = String(r?.amount ?? "").trim();
    if (!isAddress(raw)) { out.push({ line: i + 1, to: raw.slice(0, 64), amount, keep: false, why: "not an address" }); continue; }
    const a = lc(raw);
    if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) { out.push({ line: i + 1, to: getAddress(a), amount, keep: false, why: "no amount" }); continue; }
    if (DEAD.has(a)) { out.push({ line: i + 1, to: getAddress(a), amount, keep: false, why: "the zero or dead address" }); continue; }
    if (a === lc(T)) { out.push({ line: i + 1, to: getAddress(a), amount, keep: false, why: "the coin's own contract" }); continue; }
    if (a === lc(F)) { out.push({ line: i + 1, to: getAddress(a), amount, keep: false, why: "the sending wallet itself" }); continue; }
    if (merged.has(a)) { const m = merged.get(a); m.dupes.push(i + 1); m.amounts.push(amount); continue; }
    merged.set(a, { line: i + 1, to: getAddress(a), amounts: [amount], dupes: [] });
  }
  const uniq = [...merged.values()];

  // 2. what each address is: a contract that is not a wallet, a scam mark (Blockscout), then its first funder
  const { rpc } = await import("./robinhood.mjs");
  const info = await pool(uniq, 6, async (u) => {
    const a = lc(u.to);
    const code = await rpc("robinhood", "eth_getCode", [a, "latest"]).catch(() => "0x");
    // an EIP-7702 account (0xef0100 + the delegate) is a plain wallet that runs code: it is read like any wallet
    const delegated = /^0xef0100/i.test(String(code || ""));
    const isContract = !delegated && String(code || "0x").length > 2;
    let name = null, scam = false;
    if (isContract) { const j = await bsv2(`/addresses/${a}`).catch(() => null); name = j?.name || (j?.implementations || [])[0]?.name || null; scam = !!j?.is_scam; }
    const f = isContract ? null : await funderOf(a);
    return { isContract, name, scam, f };
  });
  const byFunder = new Map();
  uniq.forEach((u, k) => { const f = info[k]?.f; const key = f?.by ? `w:${f.by}` : f?.tx ? `t:${lc(f.tx)}` : null; if (key) { if (!byFunder.has(key)) byFunder.set(key, []); byFunder.get(key).push(k); } });
  if (funders && store) store.writeJson(FUNDERS, funders).catch(() => {});

  for (const [k, u] of uniq.entries()) {
    const x = info[k] || {};
    const sum = u.amounts.reduce((s, v) => s + Number(v), 0);
    const amount = u.amounts.length > 1 ? String(Number(sum.toFixed(12))) : u.amounts[0];
    const note = u.dupes.length ? `listed ${u.dupes.length + 1} times (lines ${[u.line, ...u.dupes].join(", ")}): merged into one row` : null;
    if (x.scam) { out.push({ line: u.line, to: u.to, amount, keep: false, why: "marked as a scam address on Blockscout", note }); continue; }
    if (x.isContract && NOT_A_WALLET.test(x.name || "")) { out.push({ line: u.line, to: u.to, amount, keep: false, why: `a contract, not a wallet (${x.name}): coins sent here are lost`, note }); continue; }
    const f = x.f, key = f?.by ? `w:${f.by}` : f?.tx ? `t:${lc(f.tx)}` : null, mates = key ? byFunder.get(key) || [] : [];
    if (mates.length >= CLUSTER_MIN) {
      const by = f.by ? `the same address ${getAddress(f.by).slice(0, 8)}…` : "the same transaction";
      out.push({ line: u.line, to: u.to, amount, keep: false, flagged: true, why: `one of ${mates.length} wallets in this list that first got ETH from ${by}: a bot or bundler farm pattern`, cluster: key, note });
      continue;
    }
    out.push({ line: u.line, to: u.to, amount, keep: true, why: x.isContract ? `a contract wallet${x.name ? ` (${x.name})` : ""}: fine if it is a smart wallet, check it is not an app contract` : null, note });
  }
  out.sort((a, b) => a.line - b.line);
  const kept = out.filter((r) => r.keep);
  return {
    token: T, from: F, permit2: PERMIT2, perTx: PER_TX, rows: out,
    counts: { pasted: list.length, kept: kept.length, dropped: out.filter((r) => !r.keep && !r.flagged).length, flagged: out.filter((r) => r.flagged).length },
    note: "Sent from your own wallet through Uniswap's Permit2, in batches of up to 150. Troya never holds the coins. Flagged wallets stay out unless you put them back.",
  };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/alcinous", () => ({
    name: "Alcinous", permit2: PERMIT2, perTx: PER_TX, maxRows: MAX_ROWS,
    how: ["approve(Permit2, total) on the coin, unless Permit2 already has enough", "Permit2.approve(coin, yourself, total, now + 1 hour)", `Permit2.transferFrom([...]) with up to ${PER_TX} transfers each`],
    rule: "From your own wallet, for wallets holding 1,000,000 $TROYA or more. Troya reads the list; it never holds or moves the coins.",
  }), { weight: 1 });
  r.post("/api/alcinous/screen", async ({ body }) => screen(body || {}), { weight: 3, perMin: 6 });
}

export const _test = { screen, funderOf, setStore: (s) => { store = s; funders = null; } };
