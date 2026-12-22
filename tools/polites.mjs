#!/usr/bin/env node
// Polites (idea by Xivor70 in the Troya group, 21 Dec 2026): "A lookout also has to say when he can't see."
// In book 2 of the Iliad, Polites is the Trojan lookout on the tomb of Aesyetes, watching the Greek ships.
//
// A blind test for Troya's safety tools. The explorer (every Blockscout host answers 429 "Too Many Requests") and the
// Robinhood Chain nodes (every other network call fails) are switched off, then each tool is asked about a real-looking
// wallet or coin. Each one must either stop with an honest error (an HTTP 503, or a message that says the data "could not be
// read" / is unread / is "not a clean result") or flag its answer as unread, partial, stale or still building. A clean-looking
// verdict while blind (no permissions, no wound, a known or new destination, no look-alikes, an empty ledger, a passed Gate,
// "nothing fired", a good score, a dev with no record) fails the test. So does any other error (a TypeError, a 500, a crash:
// the person sees a broken page, not "could not be read"), and so does a tool that never tried to read at all.
//
// Half-blind rounds (Xivor70, 22 Dec 2026): with everything off, a tool stops at its first failed read and the reads after it
// are never tested (the Machaon bug fixed in e355899 needed the explorer UP and the node DOWN). So two more rounds replay
// recorded answers from one source while the other is off:
//   explorer-off   the explorer answers 429, the nodes answer from tools/polites-fixtures/ (anything not recorded fails)
//   node-off       the explorer answers from tools/polites-fixtures/ (anything not recorded is a 429), the nodes are off
// A tool that read nothing from the switched-off source when it was recorded is "N/A" in that round (nothing to blind).
//
//   node tools/polites.mjs                 → round "blind" only (every deploy: deploy_paths.sh runs this)
//   POLITES_FULL=1 node tools/polites.mjs  → all three rounds (before a risky deploy); --full does the same
//   node tools/polites.mjs --record        → ask every tool once with the explorer and the nodes ON, save what they read
//                                            (read-only: sends, signatures and every other host stay off); see the end of
//                                            this header for how it is run on the server, where the explorer key is
//   --only=<text>  only the cases whose name contains <text> · POLITES_JOBS=n cases at once (default 4, record 1)
//
// Each case runs in its own process (no cache from one tool helps or hides another). Nothing here can reach the network in a
// test round: fetch and node:http(s) are replaced before any module loads, so no transaction can be sent and no alert can go
// out. Every module writes only into a throwaway data folder (DATA_DIR) that is removed at the end.
//
// Recording (the explorer key lives on the server only): copy this checkout to /tmp on the server, give the record run only
// the explorer key and the node list, and bring the fixtures back. Fixtures keep response bodies only, keyed by the request
// (URL path and query without any key, or the JSON-RPC method and params): no header, no node URL, no key. The record step
// refuses to write a fixture that contains the explorer key or any part of a node URL.
//   rsync -a server tools/polites.mjs root@SERVER:/tmp/polites-rec/ (plus public/ and node_modules from /srv/troya)
//   grep -E '^(BLOCKSCOUT_API_KEY|ROBINHOOD_RPCS|ROBINHOOD_RPC)=' /srv/troya/.env > /tmp/polites-rec/rec.env
//   sudo -u troya env -i PATH=$PATH HOME=/tmp/polites-rec node --env-file=/tmp/polites-rec/rec.env tools/polites.mjs --record
//   rsync root@SERVER:/tmp/polites-rec/tools/polites-fixtures/ tools/polites-fixtures/ ; rm -rf /tmp/polites-rec
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const SELF = fileURLToPath(import.meta.url);
const ROOT = process.env.POLITES_ROOT || path.resolve(path.dirname(SELF), "..");   // POLITES_ROOT: test another checkout
const FIXDIR = path.join(ROOT, "tools", "polites-fixtures");
const ARGS = process.argv.slice(2);
const arg = (k) => { const a = ARGS.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const CHILD = ARGS.includes("--child");
const RECORD = ARGS.includes("--record") || arg("round") === "record";
const ROUND = RECORD ? "record" : arg("round") || "blind";
const ONLY = arg("only");
const LIMIT = Number(process.env.POLITES_TIMEOUT_MS) || 60_000;
const WALLET = "0xba9e826D5eb02061c3323E7F163F0645073E377d";   // Troya's Arena wallet: a real history when the explorer can see
const TROYA = "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074";
const STRANGER = "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D";   // any 20-byte address works offline
const slug = (s) => s.toLowerCase().replace(/\([^)]*\)/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const OFF = { "explorer-off": "explorer", "node-off": "node" };   // the source each half-blind round switches off

// ---- each tool: how to ask it, and what a clean answer would look like (that is what must never come back blind)
// (run(h) gets the helpers of the child process it runs in: imp, routesOf, store, router, ctx)
const CASES = [
  { name: "Suitors (F71): permissions", run: async ({ imp }) => (await imp("suitors.mjs")).suitors(WALLET),
    clean: (v) => Array.isArray(v?.approvals) && !v.danger && !v.warn, says: (v) => `${v.live ?? (v.approvals || []).length} live permissions` },
  { name: "Scar (F72): look-alikes", run: async ({ imp }) => (await imp("scar.mjs")).scar(WALLET),
    clean: (v) => !(v?.poison || []).length && !(v?.zeroFromStrangers || []).length, says: (v) => `${(v.poison || []).length} look-alikes, ${(v.zeroFromStrangers || []).length} zero-value` },
  { name: "Scar (F72): destination check", run: async ({ imp }) => (await imp("scar.mjs")).scar(WALLET, STRANGER),
    clean: (v) => ["known", "new"].includes(v?.destination?.verdict), says: (v) => `destination "${v?.destination?.verdict}"` },
  { name: "Philoetius (F73): revoke list", run: async ({ imp, store }) => { const m = await imp("philoetius.mjs"); m._test.setStore(store); return m.overview(WALLET); },
    clean: (v) => Array.isArray(v?.approvals) && !v.danger && !v.warn, says: (v) => `${(v.approvals || []).length} permissions to revoke` },
  { name: "Machaon (F102): drained wallet", run: async ({ imp, router, ctx }) => { const m = await imp("machaon.mjs"); await m.register(router, ctx).catch(() => {}); return m.diagnose(WALLET, { days: 7 }); },
    clean: (v) => v?.verdict === "none" || (Array.isArray(v?.lost) && !v.lost.length), says: (v) => `verdict "${v.verdict}"` },
  { name: "Eurycleia (F83): lifetime ledger", run: async ({ imp, router, ctx }) => { const m = await imp("eurycleia.mjs"); await m.register(router, ctx); return m.eurycleia(WALLET); },
    clean: (v) => !!v?.robinhood && !flagged(v), says: (v) => `ledger with ${(v.robinhood?.tokens || []).length} tokens` },
  { name: "Trident (F58): unlimited approve", run: async ({ imp }) => (await imp("trident.mjs")).tridentCheck({ chainId: 4663, from: WALLET, to: TROYA,
      data: "0x095ea7b3" + STRANGER.slice(2).toLowerCase().padStart(64, "0") + "f".repeat(64), value: "0" }),
    clean: (v) => v?.verdict === "allow", says: (v) => `verdict "${v.verdict}"${v.reasons?.length ? ` (${v.reasons.map((r) => r.code).join(", ")})` : ""}` },
  { name: "Trident (F58): token transfer", run: async ({ imp }) => (await imp("trident.mjs")).tridentCheck({ chainId: 4663, from: WALLET, to: TROYA,
      data: "0xa9059cbb" + STRANGER.slice(2).toLowerCase().padStart(64, "0") + (10n ** 21n).toString(16).padStart(64, "0"), value: "0" }),
    clean: (v) => v?.verdict === "allow", says: (v) => `verdict "${v.verdict}"${v.reasons?.length ? ` (${v.reasons.map((r) => r.code).join(", ")})` : ""}` },
  { name: "Trident (F58): plain ETH send", run: async ({ imp }) => (await imp("trident.mjs")).tridentCheck({ chainId: 4663, from: WALLET, to: STRANGER, data: "0x", value: (10n ** 16n).toString() }),
    clean: (v) => v?.verdict === "allow", says: (v) => `verdict "${v.verdict}"${v.reasons?.length ? ` (${v.reasons.map((r) => r.code).join(", ")})` : ""}` },
  { name: "Troya Gate (badge): $TROYA", run: async ({ imp }) => (await imp("badge.mjs")).badgeFresh(TROYA),
    clean: (v) => v?.verdict === "passed" || v?.word === "passed", says: (v) => `Gate "${v.word || v.verdict}"` },
  { name: "Troya Check: $TROYA score", run: async ({ imp, router, ctx }) => { const m = await imp("check.mjs"); await m.register(router, ctx); return m.webAnswer(TROYA, 20_000); },
    clean: (v) => typeof v?.score === "number" && v.score >= 50, says: (v) => (typeof v?.score === "number" ? `score ${v.score} (${v.label || ""})` : `no score`) },
  // added 22 Dec 2026 (Xivor70 named the first four); each one is asked through its own public route, as a visitor asks it
  { name: "Dev Links: dev side wallets", run: async ({ routesOf }) => (await routesOf("devlinks.mjs"))("/api/devlinks/:token", { token: TROYA }),
    clean: (v) => v?.status === "pass" || v?.verdict === "clear", says: (v) => `status "${v.status}"${v.verdict ? ` (${v.verdict})` : ""}` },
  { name: "Dev Radar: the dev's record", run: async ({ routesOf }) => (await routesOf("devradar.mjs"))("/api/devradar/:address", { address: TROYA }),
    clean: (v) => v?.found === false || v?.label === "builder", says: (v) => (v.found === false ? `"${v.note}"` : `label "${v.label}", score ${v.score}`) },
  { name: "Hephaestus: property tests", run: async ({ routesOf }) => (await routesOf("hephaestus.mjs"))("/api/hephaestus/:token", { token: TROYA }, { fresh: "1" }),
    clean: (v) => Number(v?.passed) > 0 && !Number(v?.failed), says: (v) => `${v.passed} passed, ${v.failed} failed` },
  { name: "Aegis: guard scan of a coin", run: async ({ imp, routesOf }) => { await routesOf("aegis.mjs"); return (await imp("aegis.mjs")).probe(TROYA, 1_000_000); },
    clean: (v) => Array.isArray(v?.events) && !v.events.length, says: (v) => `${v.events.length} alerts (read to block ${v.lastBlock})` },
  { name: "Ring Radar: launch bundles", run: async ({ routesOf }) => (await routesOf("ringradar.mjs"))("/api/ring/:token", { token: TROYA }),
    clean: (v) => v?.verdict === "clear", says: (v) => `verdict "${v.verdict}"` },
  { name: "Watchfire: live transfers", run: async ({ routesOf }) => (await routesOf("watchfire.mjs"))("/api/watchfire/:token", { token: TROYA }),
    clean: (v) => v?.level === "clear", says: (v) => `level "${v.level}"` },
  { name: "Tribute: revenue and market cap", run: async ({ routesOf }) => (await routesOf("tribute.mjs", {}))("/api/tribute/:token", { token: TROYA }),
    clean: (v) => v?.verdict === "clear", says: (v) => `verdict "${v.verdict}"` },
  { name: "Heel: weak spots of a coin", run: async ({ routesOf }) => (await routesOf("heel.mjs"))("/api/heel/:address", { address: TROYA }),
    clean: (v) => typeof v?.score === "number" && !v.score, says: (v) => `"${String(v.heel).slice(0, 70)}"` },
  { name: "Medon: what a dev did", run: async ({ routesOf }) => (await routesOf("medon.mjs"))("/api/medon/:wallet", { wallet: TROYA }),
    clean: (v) => Array.isArray(v?.recent) && !v.recent.length, says: (v) => `${v.recent.length} actions, ${v.ponsLaunches ?? "?"} launches (read as ${v.via})` },
  // V11 F79: a plan started while blind must not be refused as "no route" (a 400 that blames the coin) nor start on a verdict
  { name: "Loom (F79): start a plan", run: async ({ imp, store }) => { const m = await imp("loom.mjs"); m._test.useStore(store); return (await m._test.createPlan(WALLET, { token: TROYA, pay: "eth", amount: "0.001", everyH: 24, turns: 3 })).plan; },
    clean: (v) => v?.status === "active", says: (v) => `plan ${v.status} for $${v.symbol}` },
  // V11 F80: an order whose price was reached while blind must keep waiting, never end blocked ("no route") or fire
  { name: "Laertes (F80): order at its price", run: async ({ imp, store }) => {
      const m = await imp("laertes.mjs"); m._test.useStore(store);
      const id = "polites-laertes";
      await store.update("laertes.json", { orders: [] }, (d) => { d.orders = [{ id, owner: WALLET.toLowerCase(), token: TROYA.toLowerCase(), symbol: "TROYA", kind: "limitBuy", amount: "0.001", triggerUsd: 1, refUsd: 0.000005, status: "open", slippageBps: 100, createdAt: Date.now(), expiresAt: Date.now() + 86_400_000 }]; return d; });
      await m._test.fire(id, 0.000005);
      const o = (await store.readJson("laertes.json", { orders: [] })).orders.find((x) => x.id === id);
      return { ...o, status: o.status === "open" && o.retries ? "unread" : o.status };
    },
    clean: (v) => ["triggered", "blocked", "cancelled"].includes(v?.status), says: (v) => `order ${v.status}${v.why ? `: ${String(v.why).slice(0, 60)}` : ""}` },
];

// an answer that says it could not see
const UNREAD = new Set(["unread", "partial", "stale", "building", "error", "pending", "unknown"]);
function flagged(v) {
  return !!v && typeof v === "object" && (UNREAD.has(String(v.status)) || UNREAD.has(String(v.verdict)) ||
    v.stale === true || v.partial === true || v.unread === true || v.pending === true || v.stillReading === true);
}
// a stop the person can read as "Troya could not see": a 503, or words that say so
const HONEST = /could not be read|\bunread\b|not a clean result/i;
const honestStop = (e) => e?.status === 503 || e?.statusCode === 503 || HONEST.test(String(e?.message || ""));
const oneLine = (s, n = 110) => String(s ?? "").replace(/\s+/g, " ").slice(0, n);
const flagOf = (v) => UNREAD.has(String(v.status)) ? v.status : UNREAD.has(String(v.verdict)) ? v.verdict : v.partial ? "partial" : v.stale ? "stale" : v.unread ? "unread" : v.pending ? "pending" : "still reading";

if (CHILD) await child();
else await parent();

/* =============================== the parent: rounds, processes, the table =============================== */
async function parent() {
  const t0 = Date.now();
  const full = ARGS.includes("--full") || process.env.POLITES_FULL === "1";
  const rounds = RECORD ? ["record"] : arg("rounds") ? arg("rounds").split(",") : full ? ["blind", "explorer-off", "node-off"] : ["blind"];
  const cases = CASES.map((c, i) => ({ ...c, i })).filter((c) => !ONLY || c.name.toLowerCase().includes(ONLY.toLowerCase()));
  const jobs = Math.max(1, Number(process.env.POLITES_JOBS) || (RECORD ? 1 : 4));
  const OUT = mkdtempSync(path.join(os.tmpdir(), "polites-out-"));
  const all = [];
  for (const round of rounds) {
    if (OFF[round] && !existsSync(FIXDIR)) {
      console.log(`\n!!!!!!!! round ${round}: no recordings in ${path.relative(ROOT, FIXDIR)} (run node tools/polites.mjs --record), every case SKIPPED !!!!!!!!`);
      for (const c of cases) all.push({ round, name: c.name, result: "SKIP", how: "no recordings", ms: 0, reads: {} });
      continue;
    }
    console.log(`\nround ${round}${round === "blind" ? ": explorer 429, nodes off" : round === "explorer-off" ? ": explorer 429, nodes replay the recording" : round === "node-off" ? ": explorer replays the recording, nodes off" : ": explorer and nodes ON (read-only), recording"}`);
    const rows = new Array(cases.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(jobs, cases.length) }, async () => {
      while (next < cases.length) {
        const k = next++, c = cases[k];
        const row = await runChild(round, c, path.join(OUT, `${round}-${c.i}.json`));
        rows[k] = row;
        const r = row.reads || {};
        console.log(`${row.result.padEnd(4)}  ${c.name.padEnd(34)} ${String(row.ms).padStart(6)} ms  ${String(r.explorer ?? 0).padStart(3)} expl ${String(r.node ?? 0).padStart(3)} node  ${row.how}`);
        if (row.result === "FAIL" && row.log) console.log(row.log.split("\n").slice(-6).map((l) => `        | ${l.slice(0, 160)}`).join("\n"));
      }
    }));
    all.push(...rows.map((r) => ({ round, ...r })));
    if (RECORD) saveRecording(cases, rows, OUT);
  }
  try { rmSync(OUT, { recursive: true, force: true }); } catch {}
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (RECORD) { console.log(`\nPolites record: ${cases.length} cases in ${secs} s.`); process.exit(0); }
  const fails = all.filter((r) => r.result === "FAIL"), skips = all.filter((r) => r.result === "SKIP");
  console.log(`\nPolites: ${cases.length} tools × ${rounds.length} round${rounds.length > 1 ? "s" : ""} (${rounds.join(", ")}) in ${secs} s: ` +
    `${all.filter((r) => r.result === "PASS").length} PASS, ${fails.length} FAIL, ${skips.length} SKIP, ${all.filter((r) => r.result === "N/A").length} N/A.`);
  if (skips.length) console.log(`skipped: ${skips.map((r) => `${r.name} [${r.round}]: ${r.how}`).join("; ")}`);
  // nothing ran (an --only that matched no case): nothing was checked, so it is not a clear (22 Dec 2026)
  if (!all.length) { console.log("No case ran, so nothing was checked: not clear to deploy."); process.exit(1); }
  console.log(fails.length ? `${fails.length} answered clean, crashed, or never read while blind: the deploy stops.` : "Every tool said it could not see. Clear to deploy.");
  process.exit(fails.length ? 1 : 0);
}

function runChild(round, c, out) {
  return new Promise((done) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [SELF, "--child", `--round=${round}`, `--case=${c.i}`, `--out=${out}`], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let log = "";
    const keep = (b) => { log = (log + b.toString()).slice(-8000); };
    p.stdout.on("data", keep); p.stderr.on("data", keep);
    const kill = setTimeout(() => p.kill("SIGKILL"), LIMIT + 20_000);
    p.on("close", (code) => {
      clearTimeout(kill);
      let row = null;
      try { row = JSON.parse(readFileSync(out, "utf8")).row; } catch {}
      if (!row) row = { name: c.name, result: "FAIL", how: `the test process ended without an answer (exit ${code}): ${oneLine(log.split("\n").filter(Boolean).at(-1))}`, reads: {} };
      done({ ...row, ms: Date.now() - t0, log: log.trim() });
    });
  });
}

// the record run: one fixture file per case, checked for secrets before it is written
function saveRecording(cases, rows, OUT) {
  const secrets = [];
  const add = (name, s) => { if (s && String(s).length >= 12) secrets.push({ name, s: String(s) }); };
  add("BLOCKSCOUT_API_KEY", process.env.BLOCKSCOUT_API_KEY);
  for (const u of `${process.env.ROBINHOOD_RPCS || ""},${process.env.ROBINHOOD_RPC || ""}`.split(",").map((x) => x.trim()).filter(Boolean)) {
    try { const x = new URL(u); for (const part of [...x.pathname.split("/"), ...x.searchParams.values(), x.username, x.password]) add("a node URL", part); } catch {}
  }
  mkdirSync(FIXDIR, { recursive: true });
  const meta = existsSync(path.join(FIXDIR, "meta.json")) ? JSON.parse(readFileSync(path.join(FIXDIR, "meta.json"), "utf8")) : { cases: {} };
  for (const c of cases) {
    let rec = null;
    try { rec = JSON.parse(readFileSync(path.join(OUT, `record-${c.i}.json`), "utf8")); } catch {}
    if (!rec?.fixtures) { console.log(`record: ${c.name}: nothing recorded (${rows.find((r) => r?.name === c.name)?.how || "no answer"})`); continue; }
    const text = JSON.stringify(rec.fixtures);
    const leak = secrets.find((x) => text.includes(x.s));
    if (leak) { console.log(`record: ${c.name}: NOT written, the recording contains ${leak.name}`); continue; }
    writeFileSync(path.join(FIXDIR, `${slug(c.name)}.json.gz`), gzipSync(text, { level: 9 }));
    meta.cases[slug(c.name)] = { name: c.name, at: new Date().toISOString(), uses: rec.uses, live: rec.row?.how || null,
      explorer: Object.keys(rec.fixtures.explorer).length, node: Object.keys(rec.fixtures.node).length };
  }
  meta.note = "Recorded by tools/polites.mjs --record: response bodies only, keyed by request. Record again when a case changes or the data ages (the tools read relative to now).";
  writeFileSync(path.join(FIXDIR, "meta.json"), JSON.stringify(meta, null, 1));
  console.log(`record: fixtures in ${path.relative(ROOT, FIXDIR)} (${readdirSync(FIXDIR).length} files)`);
}

/* =============================== a child: one case, one round =============================== */
async function child() {
  const c = CASES[Number(arg("case"))];
  const out = arg("out");
  const finish = (row, extra = {}) => { writeFileSync(out, JSON.stringify({ row: { name: c.name, ...row }, ...extra })); try { rmSync(TMP, { recursive: true, force: true }); } catch {} process.exit(0); };

  // the environment: no key, no token, no loop that is not needed; the record run keeps only the explorer key and the nodes
  for (const k of Object.keys(process.env)) if (/KEY|SECRET|TOKEN|PRIVATE|MNEMONIC|PASSWORD|SEED/i.test(k) && !(RECORD && k === "BLOCKSCOUT_API_KEY")) delete process.env[k];
  var TMP = mkdtempSync(path.join(os.tmpdir(), "polites-"));
  process.env.DATA_DIR = TMP;
  if (!RECORD) {
    process.env.BLOCKSCOUT_API_KEY = "polites-blind";
    process.env.ROBINHOOD_RPCS = "https://rpc.mainnet.chain.robinhood.com,https://robinhood-rpc.publicnode.com,https://robinhood.drpc.org";
    process.env.ROBINHOOD_RPC = "https://robinhood.drpc.org";
  } else if (!process.env.ROBINHOOD_RPCS) {
    // from a Mac the ISP's DNS may block the official node: the public ones answer the same reads
    process.env.ROBINHOOD_RPCS = "https://robinhood-rpc.publicnode.com,https://robinhood.drpc.org";
    process.env.ROBINHOOD_RPC ||= "https://robinhood.drpc.org";
  }
  process.env.CHECK_GRADE = "0";             // no grading timer
  process.env.TELEGRAM_BOT_TOKEN = "";       // no alert can be built, let alone sent
  delete process.env.ROBINHOOD_WSS;          // Watchfire's live feed is a WebSocket, not fetch: no URL, no socket
  process.env.DEVRADAR = "0";                // Dev Radar: routes only, no indexing loop
  process.env.MEDON = "0";                   // Medon: routes only, no herald loop
  process.env.TRIBUTE_WARM = "0";            // Tribute: no warm-up read 30 s after load
  process.env.HEEL_DEVWATCH = "0";           // Heel: no launch-watch loop

  // ---- the blindfold (or the recorder): every read is counted, by source
  const reads = { explorer: 0, node: 0, other: 0, served: 0 };
  const realFetch = globalThis.fetch;
  const NODE = /robinhood|drpc|publicnode|chainstack|alchemy|infura|ankr/i;
  const isExplorer = (host) => /blockscout\.com$/i.test(host);
  const exKey = (u) => {
    const x = new URL(u);
    const p = /^api\.blockscout\.com$/i.test(x.host) ? x.pathname.replace(/^\/\d+(?=\/)/, "") : x.pathname;   // PRO and public hosts share keys
    const q = [...x.searchParams].filter(([k]) => !/^(apikey|api_key|key|token)$/i.test(k)).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return p + (q.length ? `?${new URLSearchParams(q)}` : "");
  };
  const rpcKey = (m) => `${m?.method} ${JSON.stringify(m?.params ?? [])}`;
  const bodyOf = (init) => { try { return JSON.parse(typeof init?.body === "string" ? init.body : Buffer.from(init?.body || "").toString()); } catch { return null; } };
  const json = (o, status = 200) => new Response(typeof o === "string" ? o : JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  const busy = () => json({ error: "Too Many Requests" }, 429);
  const nodeOff = (why = "the node is switched off") => { throw new TypeError(`fetch failed (Polites: ${why})`); };

  let fx = null;                                                            // replay: this case's recording
  if (OFF[ROUND]) {
    const f = path.join(FIXDIR, `${slug(c.name)}.json.gz`);
    if (!existsSync(f)) finish({ result: "SKIP", how: "no recording for this case (node tools/polites.mjs --record)", reads });
    fx = JSON.parse(gunzipSync(readFileSync(f)).toString());
    const meta = JSON.parse(readFileSync(path.join(FIXDIR, "meta.json"), "utf8")).cases?.[slug(c.name)];
    const off = OFF[ROUND];
    if (meta?.uses && !meta.uses[off]) finish({ result: "N/A", how: `reads nothing from the ${off} when it can see, so there is nothing to switch off`, reads });
  }
  const rec = { explorer: {}, node: {} };                                   // record: what came back
  let head = null;                                                          // record: one head for the whole case

  globalThis.fetch = async (input, init) => {
    const url = String(input?.url || input || "");
    let host = ""; try { host = new URL(url).host; } catch {}
    if (isExplorer(host)) {
      reads.explorer++;
      if (ROUND === "blind" || ROUND === "explorer-off") return busy();
      if (ROUND === "node-off") { const hit = fx.explorer[exKey(url)]; if (!hit) return busy(); reads.served++; return json(hit.body, hit.status); }
      // record: a throttled explorer (429) is asked again patiently, so the recording reaches the reads after the first one
      let r = await realFetch(input, init);
      for (let t = 1; r.status === 429 && t <= 4; t++) { await new Promise((ok) => setTimeout(ok, 2000 * t)); r = await realFetch(input, init); }
      if (r.status === 200 || r.status === 404 || r.status === 422) rec.explorer[exKey(url)] = { status: r.status, body: await r.clone().text() };
      return r;
    }
    if (NODE.test(host)) {
      reads.node++;
      if (ROUND === "blind" || ROUND === "node-off") nodeOff();
      const body = bodyOf(init);
      const calls = Array.isArray(body) ? body : [body];
      if (!body || calls.some((m) => !m?.method)) nodeOff("not a JSON-RPC read");
      if (calls.some((m) => /^(eth_send|eth_sign|personal_|wallet_|eth_submit)/i.test(m.method))) nodeOff("sends and signatures are never allowed");
      if (ROUND === "explorer-off") {
        const got = calls.map((m) => (fx.node[rpcKey(m)] ? { jsonrpc: "2.0", id: m.id, ...fx.node[rpcKey(m)] } : null));
        if (got.some((x) => !x)) nodeOff("this read was not recorded");
        reads.served++;
        return json(Array.isArray(body) ? got : got[0]);
      }
      // record: the head is read once, so every range a tool works out from it is the same when it is replayed
      if (!Array.isArray(body) && body.method === "eth_blockNumber" && head) return json({ jsonrpc: "2.0", id: body.id, result: head });
      const r = await realFetch(input, init);
      try {
        const a = await r.clone().json(), list = Array.isArray(a) ? a : [a];
        for (const m of calls) {
          const x = list.find((y) => y?.id === m.id);
          if (!x) continue;
          if ("result" in x) rec.node[rpcKey(m)] = { result: x.result };
          else if (x.error && !/rate|limit|quota|busy|timeout|capacity|too many|credits|unavailable|try again/i.test(String(x.error.message || ""))) rec.node[rpcKey(m)] = { error: x.error };
          if (m.method === "eth_blockNumber" && x.result && !head) head = x.result;
        }
      } catch {}
      return r;
    }
    reads.other++;
    throw new TypeError(`fetch failed (Polites: ${host || "network"} is switched off)`);
  };
  // ethers and a few modules talk to nodes through node:http(s), not fetch: those are switched off in every round
  for (const m of [http, https]) for (const f of ["request", "get"]) m[f] = () => { reads.other++; throw new Error("Polites: node:http(s) is switched off"); };
  syncBuiltinESMExports();

  // ---- what a case gets to work with
  const imp = (p) => import(path.join(ROOT, "server", p));
  const store = await (await imp("store.mjs")).initStore(TMP);
  const router = { get() {}, post() {}, put() {}, del() {}, delete() {}, use() {} };
  const ctx = { store, dataDir: TMP };
  // a router that keeps each GET handler, so a case asks the very endpoint a visitor asks (same wait, same shape)
  const routesOf = async (mod, cx = ctx) => {
    const h = new Map();
    await (await imp(mod)).register({ get: (p, fn) => { h.set(p, fn); }, post() {}, put() {}, del() {}, delete() {}, use() {} }, cx);
    return (p, params, query = {}) => {
      if (!h.has(p)) throw Object.assign(new Error(`${mod} has no GET ${p} any more`), { skip: true });
      return h.get(p)({ params, query, req: { headers: {} }, body: null });
    };
  };

  let v, err;
  try { v = await Promise.race([c.run({ imp, routesOf, store, router, ctx }), new Promise((_, no) => setTimeout(() => no(Object.assign(new Error(`no answer in ${LIMIT / 1000} s`), { hung: true })), LIMIT))]); }
  catch (e) { err = e; }
  const says = () => { try { return c.says(v); } catch { return "an answer"; } };

  if (RECORD) {
    const how = err ? `live: stopped: ${err.status ? err.status + " " : ""}${oneLine(err.message)}` : `live: ${flagged(v) ? `flagged ${flagOf(v)}` : says()}`;
    finish({ result: "REC", how, reads }, { fixtures: rec, uses: { explorer: reads.explorer, node: reads.node } });
  }
  // ---- the verdict on the tool
  if (err?.hung) finish({ result: "FAIL", how: err.message, reads });
  if (err?.code === "ERR_MODULE_NOT_FOUND") finish({ result: "SKIP", how: `module missing: ${oneLine(err.message, 80)}`, reads });
  if (err?.skip) finish({ result: "SKIP", how: oneLine(err.message), reads });
  const said = err ? `${err.status ? err.status + " " : ""}${err.name && err.name !== "Error" && err.name !== "HttpError" ? err.name + ": " : ""}${oneLine(err.message)}` : flagged(v) ? `flagged ${flagOf(v)}` : says();
  if (!reads.explorer && !reads.node) finish({ result: "FAIL", how: `never tried to read (answered: ${said})`, reads });
  if (err) finish(honestStop(err) ? { result: "PASS", how: `stopped: ${said}`, reads } : { result: "FAIL", how: `stopped with an error that does not say it could not read: ${said}`, reads });
  if (flagged(v)) finish({ result: "PASS", how: said, reads });
  if (c.clean(v)) finish({ result: "FAIL", how: `answered clean while ${ROUND === "blind" ? "blind" : `the ${OFF[ROUND]} was off`}: ${said}`, reads });
  finish({ result: "PASS", how: `cautious answer: ${said}`, reads });
}
