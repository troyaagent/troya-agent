// F82 Phemius (V11 Penelope, 30 Nov 2026): a record anyone can replay. Phemius was the bard of Ithaca who sang for the suitors
// under compulsion and was spared because he had kept a true account. Here every action an Agent Wallet takes is kept the
// same way, so anyone can check that the agent stayed inside what its owner allowed:
//   · the mandate: the limits in force when the agent acted (Scepter: per-trade and daily caps, markets, pause, kill switch),
//     hashed, so a change of limits is a new mandate
//   · each action (swap, withdraw, perps, …) sealed with Troya's other receipts (server/seal.mjs): what it was, its status,
//     its transactions and the mandate hash it ran under
//   · every hour the Seal chain's head is written on Robinhood Chain (a zero-value transaction from the gas sponsor), so a
//     receipt cannot be changed after that hour without the anchor showing it
// The public record holds what the chain already shows (kinds, amounts in the summary, transactions) and the hashes; the
// owner's own notes and the agent's reasoning are never published.
//   GET /api/phemius/:wallet      an Agent Wallet owner's record (newest first), the mandate now, the last hourly anchor
import { getAddress, isAddress, keccak256, toUtf8Bytes } from "ethers";
import { HttpError } from "./api.mjs";

const FILE = "phemius.json";   // { byOwner: { owner: [entry] }, anchors: [{ hour, head, tx }] }
const HOUR = 3_600_000;
const lc = (s) => String(s || "").toLowerCase();
let store = null, busy = false;

const stable = (o) => JSON.stringify(o, Object.keys(o || {}).sort());
let mandateOverride = null;   // tests only
export async function mandateOf(owner) {
  if (mandateOverride) return mandateOverride(owner);
  const P = await import("./policy.mjs");
  const p = await P.getPolicy(owner);
  const e = p.effective || {};
  const m = { killSwitch: !!e.killSwitch, paused: !!e.paused, perTradeUsd: e.perTradeUsd ?? null, dailyUsd: e.dailyUsd ?? null, maxLeverage: e.maxLeverage ?? null,
    allowedPerps: Array.isArray(e.allowedPerps) ? [...e.allowedPerps].sort() : [] };
  return { hash: keccak256(toUtf8Bytes(stable(m))), mandate: m };
}
const txsOf = (data) => {
  const out = new Set();
  const walk = (x, d = 0) => { if (d > 4 || x == null) return; if (typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x)) out.add(x); else if (typeof x === "object") for (const v of Object.values(x)) walk(v, d + 1); };
  walk(data);
  return [...out].slice(0, 6);
};

/** journal.mjs calls this for every Agent Wallet action it logs. Never throws to the caller. */
export async function sealAction(rec) {
  try {
    if (!store || !rec?.address || !String(rec.kind || "").startsWith("agent-wallet.")) return;
    const { hash: mandate } = await mandateOf(rec.address).catch(() => ({ hash: null }));
    const txs = txsOf(rec.data);
    const pub = { id: rec.id, t: rec.t, kind: rec.kind, summary: rec.summary, status: rec.status, source: rec.source, txs, mandate };
    const { seal } = await import("./seal.mjs");
    const receipt = await seal("phemius", rec.address, pub, `${rec.kind}: ${rec.summary}`.slice(0, 120)).catch(() => null);
    await store.update(FILE, { byOwner: {}, anchors: [] }, (d) => {
      d.byOwner ||= {};
      const l = (d.byOwner[lc(rec.address)] ||= []);
      l.push({ ...pub, receipt: receipt?.hash || null, seq: receipt?.seq ?? null });
      d.byOwner[lc(rec.address)] = l.slice(-500);
      return d;
    });
  } catch (e) { console.warn("[phemius]", e.message); }
}

// every hour: the Seal chain's head on Robinhood Chain, if it moved since the last hourly anchor
async function anchorHour() {
  if (busy || !store || process.env.PHEMIUS_ANCHOR === "0") return;
  busy = true;
  try {
    const st = await store.readJson("seal.json", {});
    const head = st.head;
    if (!head) return;
    const d = await store.readJson(FILE, { byOwner: {}, anchors: [] });
    const last = (d.anchors || []).at(-1);
    const hour = new Date(Math.floor(Date.now() / HOUR) * HOUR).toISOString().slice(0, 13);
    if (last && (last.head === head || last.hour === hour)) return;
    const to = await (await import("./gateapi.mjs")).attestorAddress();
    const data = "0x" + Buffer.from(`TROYA-PHEMIUS ${hour} `).toString("hex") + head.slice(2);
    const out = await (await import("./gas.mjs")).sponsorTx({ to, data, kind: "phemius-anchor", maxEth: 0.0002 });
    if (out.status === 1) await store.update(FILE, { byOwner: {}, anchors: [] }, (x) => { x.anchors = [...(x.anchors || []), { hour, head, tx: out.hash, seq: st.seq }].slice(-200); return x; });
  } catch (e) { console.warn("[phemius] anchor", e.message); }
  finally { busy = false; }
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/phemius/:wallet", async ({ params }) => {
    if (!isAddress(String(params.wallet || ""))) throw new HttpError(400, "Send the Agent Wallet owner's address.");
    const W = getAddress(lc(params.wallet));
    const d = await store.readJson(FILE, { byOwner: {}, anchors: [] });
    const list = (d.byOwner?.[lc(W)] || []).slice().reverse().slice(0, 200);
    const now = await mandateOf(W).catch(() => null);
    const anchor = (d.anchors || []).at(-1) || null;
    return { owner: W, actions: list.length, record: list.map((x) => ({ ...x, receiptUrl: x.receipt ? `/api/seal/receipts?day=${new Date(x.t).toISOString().slice(0, 10)}&kind=phemius` : null, txUrls: (x.txs || []).map((h) => `https://robinhoodchain.blockscout.com/tx/${h}`) })),
      mandateNow: now, lastAnchor: anchor ? { ...anchor, url: `https://robinhoodchain.blockscout.com/tx/${anchor.tx}` } : null,
      replay: "Each entry is a Troya Seal receipt (hash = keccak256 of its core fields, signed by the attestor and with ML-DSA-65, linked to the receipt before it). The Seal chain's head is written on Robinhood Chain every hour (lastAnchor). Check that every action's mandate hash matches the limits in force and that its transactions are on chain.",
      note: "The public record shows what the chain already shows plus hashes. The owner's notes and the agent's reasoning are never published." };
  }, { weight: 1, perMin: 30 });
  setTimeout(() => anchorHour().catch(() => {}), 5 * 60_000).unref?.();
  setInterval(() => anchorHour().catch(() => {}), 10 * 60_000).unref?.();
}

export const _test = { mandateOf, txsOf, sealAction, setStore: (s) => { store = s; }, setMandate: (f) => { mandateOverride = f; } };
