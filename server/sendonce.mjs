// One send, never two. Robinhood Chain's sequencer sometimes accepts a transaction and then refuses the same one sent again
// ("nonce has already been used", "already known", "nonce too low"): ethers throws although the transaction is on chain.
// 1 Dec 2026: the router poke at 11:00 went through and was logged as failed. Where a failed send is retried or a claim is
// not recorded (the stakers' share, a free-gas drip, an Agent Wallet trade), that error could pay twice. sendOnce looks the
// signed transaction up by its hash before it lets such an error through: if it is on chain, the send went through.
//
// The nonce (1 Dec 2026, 23:07: the burn after an hourly buyback was signed with the buyback's own nonce, because the node
// still counted the old one a second after the buyback, so the burn never ran and the bought $TROYA stayed unburned): each
// send uses the higher of the node's pending count and the next nonce this process last used for that wallet on that
// chain. A stale count can then never reuse a nonce this process just spent. Nothing is ever resent with a new nonce after
// a refusal: if a refused transaction were in fact mined late, that would run it twice.
import { keccak256 } from "ethers";

const DUP = /already known|nonce has already been used|nonce too low/i;
const NEXT = new Map();          // "chainId:address" → { n, at }
const KEEP_MS = 120_000;         // a remembered nonce older than this gives way to the node's own count

async function nonceFor(w, req) {
  if (req?.nonce != null || typeof w?.getAddress !== "function" || !w?.provider) return null;   // the caller manages it
  const addr = String(await w.getAddress()).toLowerCase();
  const chainId = req?.chainId != null ? String(req.chainId) : String((await w.provider.getNetwork()).chainId);
  const key = `${chainId}:${addr}`;
  const chain = await w.provider.getTransactionCount(addr, "pending");
  const mine = NEXT.get(key);
  const n = Math.max(Number(chain), mine && Date.now() - mine.at < KEEP_MS ? mine.n : 0);
  return { key, n };
}

const isRaw = (x) => typeof x === "string" && /^0x[0-9a-f]{60,}$/i.test(x);
function rawOf(e) {
  if (isRaw(e?.transaction)) return e.transaction;
  for (const p of [e?.payload, e?.error?.payload, e?.info?.payload]) {
    if (p?.method === "eth_sendRawTransaction" && isRaw(p.params?.[0])) return p.params[0];
  }
  return null;
}

export async function sendOnce(w, req, { waitMs = 30_000 } = {}) {
  const slot = await nonceFor(w, req).catch(() => null);
  const tx = slot ? { ...req, nonce: slot.n } : req;
  try {
    const sent = await w.sendTransaction(tx);
    if (slot) NEXT.set(slot.key, { n: slot.n + 1, at: Date.now() });
    return sent;
  } catch (e) {
    const dup = e?.code === "NONCE_EXPIRED" || [e?.message, e?.error?.message, e?.info?.error?.message].some((m) => DUP.test(String(m || "")));
    // ethers keeps the signed transaction in e.transaction, except for "could not coalesce error", where it is only in the
    // JSON-RPC payload (9 Dec 2026: the Seal anchor for 8 Dec landed, was logged as failed, and was never recorded)
    const raw = rawOf(e);
    if (!dup || !raw || !w?.provider) { if (slot) NEXT.delete(slot.key); throw e; }
    const hash = keccak256(raw);
    const rc = await w.provider.waitForTransaction(hash, 1, waitMs).catch(() => null);
    if (!rc) { if (slot) NEXT.delete(slot.key); throw e; }   // not this transaction on chain: the error stands
    if (slot) NEXT.set(slot.key, { n: slot.n + 1, at: Date.now() });
    console.warn(`[sendonce] ${hash} was refused as a repeat but is on chain (block ${rc.blockNumber}): counted as sent`);
    return { hash, nonce: tx?.nonce ?? null, wait: async () => rc };
  }
}

export const _test = { DUP, NEXT, nonceFor, rawOf };
