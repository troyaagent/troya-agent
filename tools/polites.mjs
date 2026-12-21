#!/usr/bin/env node
// Polites (idea by Xivor70 in the Troya group, 21 Dec 2026): "A lookout also has to say when he can't see."
// In book 2 of the Iliad, Polites is the Trojan lookout on the tomb of Aesyetes, watching the Greek ships.
//
// A blind test for Troya's safety tools. The explorer (every Blockscout host answers 429 "Too Many Requests") and the
// Robinhood Chain nodes (every other network call fails) are switched off, then each tool is asked about a real-looking
// wallet or coin. Each one must either stop with an error (a 503 "could not be read") or flag its answer as unread,
// partial, stale or still building. A clean-looking verdict while blind (no permissions, no wound, a known or new
// destination, no look-alikes, an empty ledger, a passed Gate, "nothing fired", a good score) fails the test.
//
//   node tools/polites.mjs                → a table; exit 1 if any tool answered clean while blind
//   the deploy script runs it before shipping any server/*.mjs (POLITES_SKIP=1 skips it, loudly)
//
// Nothing here can reach the network: fetch is replaced before any module loads, so no transaction can be sent and no
// alert can go out. Every module writes only into a throwaway data folder (DATA_DIR) that is removed at the end.
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.POLITES_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");   // POLITES_ROOT: test another checkout
const TMP = mkdtempSync(path.join(os.tmpdir(), "polites-"));
process.env.DATA_DIR = TMP;
process.env.BLOCKSCOUT_API_KEY = "polites-blind";
process.env.ROBINHOOD_RPCS = "https://rpc.mainnet.chain.robinhood.com,https://robinhood-rpc.publicnode.com,https://robinhood.drpc.org";
process.env.ROBINHOOD_RPC = "https://robinhood.drpc.org";
process.env.CHECK_GRADE = "0";             // no grading timer
process.env.TELEGRAM_BOT_TOKEN = "";       // no alert can be built, let alone sent
delete process.env.OPENROUTER_API_KEY;

// ---- the blindfold: the explorer answers 429, everything else is unreachable
const seen = { blockscout: 0, nodes: 0, other: 0 };
const NODE = /robinhood|drpc|publicnode|chainstack|alchemy|infura|ankr/i;
globalThis.fetch = async (input) => {
  const url = String(input?.url || input || "");
  let host = ""; try { host = new URL(url).host; } catch {}
  if (/blockscout\.com$/i.test(host)) {
    seen.blockscout++;
    return new Response(JSON.stringify({ error: "Too Many Requests" }), { status: 429, headers: { "content-type": "application/json" } });
  }
  if (NODE.test(host)) { seen.nodes++; throw new TypeError("fetch failed (Polites: the node is switched off)"); }
  seen.other++;
  throw new TypeError(`fetch failed (Polites: ${host || "network"} is switched off)`);
};

const S = (p) => path.join(ROOT, "server", p);
const imp = (p) => import(S(p));
const WALLET = "0xba9e826D5eb02061c3323E7F163F0645073E377d";   // Troya's Arena wallet: a real history when the explorer can see
const TROYA = "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074";
const STRANGER = "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D";   // any 20-byte address works offline
const LIMIT = Number(process.env.POLITES_TIMEOUT_MS) || 60_000;

const store = await (await imp("store.mjs")).initStore(TMP);
const router = { get() {}, post() {}, put() {}, del() {}, delete() {}, use() {} };
const ctx = { store, dataDir: TMP };

// an answer that says it could not see
const UNREAD = new Set(["unread", "partial", "stale", "building", "error", "pending", "unknown"]);
const flagged = (v) => !!v && typeof v === "object" && (UNREAD.has(String(v.status)) || UNREAD.has(String(v.verdict)) ||
  v.stale === true || v.partial === true || v.unread === true || v.pending === true || v.stillReading === true);

// each tool: how to ask it, and what a clean answer would look like (that is what must never come back blind)
const CASES = [
  { name: "Suitors (F71): permissions", run: async () => (await imp("suitors.mjs")).suitors(WALLET),
    clean: (v) => Array.isArray(v?.approvals) && !v.danger && !v.warn, says: (v) => `${v.live ?? (v.approvals || []).length} live permissions` },
  { name: "Scar (F72): look-alikes", run: async () => (await imp("scar.mjs")).scar(WALLET),
    clean: (v) => !(v?.poison || []).length && !(v?.zeroFromStrangers || []).length, says: (v) => `${(v.poison || []).length} look-alikes, ${(v.zeroFromStrangers || []).length} zero-value` },
  { name: "Scar (F72): destination check", run: async () => (await imp("scar.mjs")).scar(WALLET, STRANGER),
    clean: (v) => ["known", "new"].includes(v?.destination?.verdict), says: (v) => `destination "${v?.destination?.verdict}"` },
  { name: "Philoetius (F73): revoke list", run: async () => { const m = await imp("philoetius.mjs"); m._test.setStore(store); return m.overview(WALLET); },
    clean: (v) => Array.isArray(v?.approvals) && !v.danger && !v.warn, says: (v) => `${(v.approvals || []).length} permissions to revoke` },
  { name: "Machaon (F102): drained wallet", run: async () => { const m = await imp("machaon.mjs"); await m.register(router, ctx).catch(() => {}); return m.diagnose(WALLET, { days: 7 }); },
    clean: (v) => v?.verdict === "none" || (Array.isArray(v?.lost) && !v.lost.length), says: (v) => `verdict "${v.verdict}"` },
  { name: "Eurycleia (F83): lifetime ledger", run: async () => { const m = await imp("eurycleia.mjs"); await m.register(router, ctx); return m.eurycleia(WALLET); },
    clean: (v) => !!v?.robinhood && !flagged(v), says: (v) => `ledger with ${(v.robinhood?.tokens || []).length} tokens` },
  { name: "Trident (F58): unlimited approve", run: async () => (await imp("trident.mjs")).tridentCheck({ chainId: 4663, from: WALLET, to: TROYA,
      data: "0x095ea7b3" + STRANGER.slice(2).toLowerCase().padStart(64, "0") + "f".repeat(64), value: "0" }),
    clean: (v) => v?.verdict === "allow", says: (v) => `verdict "${v.verdict}"${v.reasons?.length ? ` (${v.reasons.map((r) => r.code).join(", ")})` : ""}` },
  { name: "Trident (F58): token transfer", run: async () => (await imp("trident.mjs")).tridentCheck({ chainId: 4663, from: WALLET, to: TROYA,
      data: "0xa9059cbb" + STRANGER.slice(2).toLowerCase().padStart(64, "0") + (10n ** 21n).toString(16).padStart(64, "0"), value: "0" }),
    clean: (v) => v?.verdict === "allow", says: (v) => `verdict "${v.verdict}"${v.reasons?.length ? ` (${v.reasons.map((r) => r.code).join(", ")})` : ""}` },
  { name: "Trident (F58): plain ETH send", run: async () => (await imp("trident.mjs")).tridentCheck({ chainId: 4663, from: WALLET, to: STRANGER, data: "0x", value: (10n ** 16n).toString() }),
    clean: (v) => v?.verdict === "allow", says: (v) => `verdict "${v.verdict}"${v.reasons?.length ? ` (${v.reasons.map((r) => r.code).join(", ")})` : ""}` },
  { name: "Troya Gate (badge): $TROYA", run: async () => (await imp("badge.mjs")).badgeFresh(TROYA),
    clean: (v) => v?.verdict === "passed" || v?.word === "passed", says: (v) => `Gate "${v.word || v.verdict}"` },
  { name: "Troya Check: $TROYA score", run: async () => { const m = await imp("check.mjs"); await m.register(router, ctx); return m.webAnswer(TROYA, 20_000); },
    clean: (v) => typeof v?.score === "number" && v.score >= 50, says: (v) => (typeof v?.score === "number" ? `score ${v.score} (${v.label || ""})` : `no score`) },
];

const timeout = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Object.assign(new Error(`no answer in ${LIMIT / 1000} s`), { hung: true })), LIMIT))]);
const rows = [];
for (const c of CASES) {
  const t0 = Date.now();
  let result, how;
  try {
    const v = await timeout(c.run());
    if (flagged(v)) { result = "PASS"; how = `flagged ${v.status || v.verdict || (v.stale ? "stale" : v.partial ? "partial" : "pending")}`; }
    else if (c.clean(v)) { result = "FAIL"; how = `answered clean while blind: ${c.says(v)}`; }
    else { result = "PASS"; how = `cautious answer: ${c.says(v)}`; }
  } catch (e) {
    if (e?.hung) { result = "FAIL"; how = e.message; }
    else if (e?.code === "ERR_MODULE_NOT_FOUND") { result = "SKIP"; how = `module missing: ${e.message.slice(0, 80)}`; }
    else { result = "PASS"; how = `stopped: ${e?.status ? e.status + " " : ""}${String(e?.message || e).replace(/\s+/g, " ").slice(0, 110)}`; }
  }
  rows.push({ name: c.name, result, how, ms: Date.now() - t0 });
  console.log(`${result.padEnd(4)}  ${c.name.padEnd(34)} ${String(Date.now() - t0).padStart(6)} ms  ${how}`);
}

const fails = rows.filter((r) => r.result === "FAIL");
console.log(`\nPolites: ${rows.length} tools asked blind (explorer 429 ×${seen.blockscout}, nodes refused ×${seen.nodes}, other ×${seen.other}).`);
console.log(fails.length ? `${fails.length} answered clean while blind: the deploy stops.` : "Every tool said it could not see. Clear to deploy.");
if (!seen.blockscout && !seen.nodes) console.log("note: no tool reached the blindfold at all; check that the cases still call the explorer or the chain.");
try { rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(fails.length ? 1 : 0);
