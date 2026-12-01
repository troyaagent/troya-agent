// One send, never two. Robinhood Chain's sequencer sometimes accepts a transaction and then refuses the same one sent again
// ("nonce has already been used", "already known", "nonce too low"): ethers throws although the transaction is on chain.
// 1 Dec 2026: the router poke at 11:00 went through and was logged as failed. Where a failed send is retried or a claim is
// not recorded (the stakers' share, a free-gas drip, an Agent Wallet trade), that error could pay twice. sendOnce looks the
// signed transaction up by its hash before it lets such an error through: if it is on chain, the send went through.
import { keccak256 } from "ethers";

const DUP = /already known|nonce has already been used|nonce too low/i;

export async function sendOnce(w, req, { waitMs = 30_000 } = {}) {
  try { return await w.sendTransaction(req); }
  catch (e) {
    const dup = e?.code === "NONCE_EXPIRED" || DUP.test(String(e?.message || ""));
    const raw = typeof e?.transaction === "string" && e.transaction.startsWith("0x") ? e.transaction : null;
    if (!dup || !raw || !w?.provider) throw e;
    const hash = keccak256(raw);
    const rc = await w.provider.waitForTransaction(hash, 1, waitMs).catch(() => null);
    if (!rc) throw e;   // not this transaction on chain: the error stands
    console.warn(`[sendonce] ${hash} was refused as a repeat but is on chain (block ${rc.blockNumber}): counted as sent`);
    return { hash, nonce: req?.nonce ?? null, wait: async () => rc };
  }
}

export const _test = { DUP };
