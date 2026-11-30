// Themis (V11 Penelope, idea by Xivor70 in the Telegram group, 30 Nov 2026): a signed right of reply on every check page.
// In the Odyssey, Telemachus calls on Themis, who opens and closes the assemblies where every side may speak. A coin's team
// could only contest a Troya Check by email, and its own words never reached the page. Now the team answers in public:
//
//   · one reply per coin, from the coin's Pons deployer or its creator-fee recipient (the same rule as an Oath), signed with
//     EIP-712 (domain "Troya Themis" v1, chain 4663), contract wallets included (ERC-1271 / ERC-6492, server/sigcheck.mjs)
//   · it answers one finding (or the score as a whole) in up to 280 characters, with one transaction or address as evidence
//   · shown as "the team's words, not checked by Troya": no tick, and the score never moves because of it. The score only
//     moves when the chain does, so the page keeps the score at the moment of the reply next to the score now
//   · every reply is sealed with Troya's other receipts (server/seal.mjs); a newer signed reply replaces the older one, and
//     the older one stays listed as replaced
//   · Troya can hide a reply that breaks the rules (a scam link, abuse, someone else's address as "evidence"), but a hidden
//     reply is shown as hidden, with the date and the reason, never silently removed
//   · Pons coins first
//
//   GET  /api/themis                  every coin with a reply
//   GET  /api/themis/:token           the reply on one coin, its history, and the typed data to sign
//   POST /api/themis                  { token, reply: { finding, text, evidence, issuedAt }, signature }
//   POST /api/themis/:token/hide      { reason }   (admins, signed in)
import { getAddress, isAddress, verifyTypedData, TypedDataEncoder } from "ethers";
import { HttpError } from "./api.mjs";

const FILE = "themis.json";
const DOMAIN = { name: "Troya Themis", version: "1", chainId: 4663 };
const TYPES = { Reply: [{ name: "token", type: "address" }, { name: "finding", type: "string" }, { name: "text", type: "string" }, { name: "evidence", type: "string" }, { name: "issuedAt", type: "uint64" }] };
const MAX_TEXT = 280, MAX_FINDING = 140;
const WHOLE = "The score as a whole";
const lc = (s) => String(s || "").toLowerCase();
const TX_RE = /^0x[0-9a-fA-F]{64}$/, ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
// links, handles and contact bait are not part of a reply: the evidence field carries the one on-chain proof
const BAIT_RE = /(https?:\/\/|www\.|t\.me\/|\bdm\s+me\b|\bdm\s+us\b|@[A-Za-z0-9_]{3,})/i;
let store = null;
let mem = {};   // token (lower case) → { current, history }
let ponsOverride = null;   // tests only

export const themisTypedData = { domain: DOMAIN, types: TYPES, primaryType: "Reply" };
const evidenceUrl = (e) => (TX_RE.test(e) ? `https://robinhoodchain.blockscout.com/tx/${e}` : `https://robinhoodchain.blockscout.com/address/${getAddress(lc(e))}`);
const clean = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();

async function load() {
  try { const d = store ? await store.readJson(FILE, {}) : {}; mem = d && typeof d === "object" ? d : {}; } catch { /* keep the last copy */ }
}

/** What the check page and the API show for a coin: the live reply (or the hidden mark), never more than that. */
export function themisOf(address) {
  const e = mem[lc(address)];
  const c = e?.current;
  if (!c) return null;
  if (c.hidden) return { status: "hidden", hiddenAt: c.hidden.at, reason: c.hidden.reason, signedAt: c.issuedAt * 1000, by: c.role };
  return { status: "shown", finding: c.finding, text: c.text, evidence: c.evidence, evidenceUrl: evidenceUrl(c.evidence), by: c.role, signer: c.signer,
    signedAt: c.issuedAt * 1000, receivedAt: c.at, scoreAtReply: c.scoreAtReply || null, receipt: c.receipt || null, replaced: (e.history || []).length,
    label: "The team's words, not checked by Troya. The score does not move because of a reply; it moves only when the chain does.",
    oathLine: "Words say, an Oath binds." };
}

async function scoreNow(A) {
  try { const C = await import("./check.mjs"); return C.scoreNow ? await C.scoreNow(A) : null; } catch { return null; }
}

async function take({ token, reply, signature }) {
  if (!isAddress(String(token || ""))) throw new HttpError(400, "token must be a coin address on Robinhood Chain.");
  const A = getAddress(lc(token));
  const m = {
    token: A,
    finding: clean(reply?.finding).slice(0, MAX_FINDING) || WHOLE,
    text: clean(reply?.text),
    evidence: String(reply?.evidence || "").trim(),
    issuedAt: Math.round(Number(reply?.issuedAt || 0)),
  };
  if (!m.text) throw new HttpError(400, "Write the reply (up to 280 characters).");
  if ([...m.text].length > MAX_TEXT) throw new HttpError(400, `A reply is at most ${MAX_TEXT} characters.`);
  if (clean(reply?.finding).length > MAX_FINDING) throw new HttpError(400, `The finding name is at most ${MAX_FINDING} characters.`);
  if (BAIT_RE.test(m.text) || BAIT_RE.test(m.finding)) throw new HttpError(400, "No links or @handles in a reply. Put your one proof in the evidence field: a transaction hash or an address.");
  if (!TX_RE.test(m.evidence) && !ADDR_RE.test(m.evidence)) throw new HttpError(400, "Evidence is one transaction hash (0x + 64 hex) or one address (0x + 40 hex) on Robinhood Chain.");
  if (!m.issuedAt || Math.abs(Date.now() / 1000 - m.issuedAt) > 3600) throw new HttpError(400, "issuedAt must be the signing time in seconds (within the last hour).");
  // the message as signed must be exactly what is stored, so the text is signed after the same clean-up the server does
  if (clean(reply?.text) !== String(reply?.text ?? "").trim() || (reply?.finding != null && clean(reply.finding) !== String(reply.finding).trim()))
    throw new HttpError(400, "The reply has extra spaces or hidden characters. Remove them and sign again.");

  const ponsState = ponsOverride || (await import("./robinhood.mjs")).ponsState;
  const ps = await ponsState(A).catch(() => null);
  if (!ps) throw new HttpError(400, "Themis is for Pons coins on Robinhood Chain for now.");
  const owners = lc(ps.deployer) === lc(ps.creatorFeeRecipient) ? { [lc(ps.deployer)]: "deployer and creator-fee wallet" }
    : { [lc(ps.deployer)]: "deployer", [lc(ps.creatorFeeRecipient)]: "creator-fee wallet" };

  // a key wallet: recover the signer; a contract wallet (Safe, Coinbase Smart Wallet): ask each owner wallet through ERC-1271
  let signer = null;
  try { const s = verifyTypedData(DOMAIN, TYPES, m, signature); if (owners[lc(s)]) signer = getAddress(s); } catch { /* not a key signature */ }
  if (!signer) {
    const { contractWalletSignedHash } = await import("./sigcheck.mjs");
    const digest = TypedDataEncoder.hash(DOMAIN, TYPES, m);
    for (const w of Object.keys(owners)) if (await contractWalletSignedHash(w, digest, signature, 4663).catch(() => false)) { signer = getAddress(w); break; }
  }
  if (!signer) throw new HttpError(403, "Only the coin's Pons deployer or its creator-fee wallet can reply on its check page, and the signature must match the reply exactly.");

  const prev = mem[lc(A)]?.current;
  if (prev && prev.issuedAt >= m.issuedAt) throw new HttpError(409, "A newer reply is already on this coin.");
  if (prev && prev.signature === signature) throw new HttpError(409, "This exact reply is already on the page.");

  const rec = { ...m, signer, role: owners[lc(signer)], signature, at: Date.now(), deployer: getAddress(ps.deployer), feeRecipient: getAddress(ps.creatorFeeRecipient), scoreAtReply: await scoreNow(A) };
  const { seal } = await import("./seal.mjs");
  const receipt = await seal("themis", A, { ...m, signer, signature }).catch(() => null);
  if (receipt?.hash) rec.receipt = { hash: receipt.hash, seq: receipt.seq, day: new Date(receipt.at).toISOString().slice(0, 10) };

  await store.update(FILE, {}, (d) => {
    const e = (d[lc(A)] ||= { current: null, history: [] });
    if (e.current) e.history = [{ ...e.current, replacedAt: rec.at }, ...(e.history || [])].slice(0, 20);
    e.current = rec;
    return d;
  });
  await load();
  import("./community.mjs").then((C) => C.notifyAdmins(`Themis: new signed reply on ${A} by the ${rec.role} ${signer.slice(0, 8)}…\nFinding: ${m.finding}\n"${m.text}"\nEvidence: ${evidenceUrl(m.evidence)}\nHide it if it breaks the rules: POST /api/themis/${A}/hide`)).catch(() => {});
  return { ok: true, reply: themisOf(A) };
}

async function hide(token, reason, by) {
  if (!isAddress(String(token || ""))) throw new HttpError(400, "token must be a coin address.");
  const A = getAddress(lc(token));
  const why = clean(reason).slice(0, 200);
  if (!why) throw new HttpError(400, "Say why the reply is hidden: the page shows the reason.");
  let found = false;
  await store.update(FILE, {}, (d) => {
    const e = d[lc(A)];
    if (e?.current) { e.current.hidden = { at: Date.now(), reason: why, by: lc(by) }; found = true; }
    return d;
  });
  if (!found) throw new HttpError(404, "No reply on this coin.");
  await load();
  const { seal } = await import("./seal.mjs");
  seal("themis-hidden", A, { reason: why, at: Date.now() }).catch(() => {});
  return { ok: true, reply: themisOf(A) };
}

export async function register(r, ctx) {
  store = ctx.store;
  await load();
  setInterval(load, 60_000).unref?.();
  r.get("/api/themis", async () => ({
    name: "Themis", rule: "One signed reply per coin, from its Pons deployer or creator-fee wallet. The team's words, not checked by Troya; the score never moves because of a reply.",
    coins: Object.entries(mem).filter(([, e]) => e?.current).map(([t]) => ({ token: getAddress(t), ...themisOf(t) })),
  }), { weight: 1 });
  r.get("/api/themis/:token", async ({ params }) => {
    if (!isAddress(String(params.token || ""))) throw new HttpError(400, "token must be a coin address.");
    const A = getAddress(lc(params.token));
    const e = mem[lc(A)];
    return { token: A, reply: themisOf(A),
      history: (e?.history || []).map((h) => ({ finding: h.finding, text: h.hidden ? null : h.text, hidden: !!h.hidden, signedAt: h.issuedAt * 1000, replacedAt: h.replacedAt, by: h.role })),
      sign: { ...themisTypedData, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }], ...TYPES },
        message: { token: A, finding: WHOLE, text: "", evidence: "", issuedAt: 0 } },
      rules: [`Up to ${MAX_TEXT} characters`, "One transaction hash or address as evidence", "No links or @handles in the text", "Signed by the coin's Pons deployer or creator-fee wallet", "A newer signed reply replaces the older one; the older one stays listed"] };
  }, { weight: 1 });
  r.post("/api/themis", async ({ body }) => take(body || {}), { weight: 2, perMin: 10 });
  r.post("/api/themis/:token/hide", async ({ req, params, body }) => {
    const { isAdminAddr } = await import("./chat.mjs");
    const { requireSession } = await import("./auth.mjs");
    const s = requireSession(req);
    if (!isAdminAddr(s.address)) throw new HttpError(403, "Admins only.");
    return hide(params.token, body?.reason, s.address);
  }, { weight: 1, perMin: 10 });
}

export const _test = { take, hide, load, clean, setStore: (s) => { store = s; mem = {}; }, setPons: (f) => { ponsOverride = f; }, DOMAIN, TYPES };
