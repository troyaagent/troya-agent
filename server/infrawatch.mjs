// Infra watch: tells the owner on Telegram (the admin chats in reports-tg.json, like the dev updates) the moment Troya's
// paid infrastructure or the server needs attention, so a plan can be raised before anything breaks. Checked every 5
// minutes; each alert at most once every 6 hours (a red one again after 1 hour if it is still red).
//   · Chainstack (the Growth node, 20M requests a month): requests counted at the RPC layer, alert at 70% and 90% of the
//     month, and early when the pace would run out before the month ends; alert when the node stops answering
//   · Blockscout PRO: alert when the client is paused (out of credits or rate limited)
//   · OpenRouter: alert when the credits left fall under $20
//   · the server: free memory under 200 MB, swap over 1.5 GB, disk over 85%
//   · RPC rate limits: a module whose reads drew more than RPC_429_ALERT_PER_HOUR (default 30) answers of 429 from an
//     upstream in the last hour (counted per calling module at the RPC layer, robinhood.mjs rpcThrottles); red at 4x
//   GET /api/infra   admins only: the numbers behind the alerts
import { readFile, statfs } from "node:fs/promises";
import { requireSession } from "./auth.mjs";
import { HttpError } from "./api.mjs";

const FILE = "infra.json", TICK = 5 * 60_000, COOL = 6 * 3600_000, COOL_RED = 3600_000;
const CS_MONTH = Number(process.env.CHAINSTACK_MONTHLY_REQUESTS || 20_000_000);
const RL_HOUR = Math.max(1, Number(process.env.RPC_429_ALERT_PER_HOUR) || 30);
// reads that still failed after the retry, per module per hour: a 429 that moved on to another node costs nothing, so the
// owner is told about lost reads, not refusals (4 Dec 2026: devlinks alerted every hour while its reads still landed)
const RL_LOST_HOUR = Math.max(1, Number(process.env.RPC_LOST_ALERT_PER_HOUR) || 25);
let store = null, csFails = 0;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

async function ownerChats() {
  const d = await store.readJson("reports-tg.json", {});
  return (d.chats || []).filter((c) => !c.off && !String(c.id).startsWith("-")).map((c) => c.id);
}
export const tellOwner = (text) => tell(text);   // other modules (Heel Hunt) tell the owner the same way
async function tell(text) {
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  if (!TOKEN) return;
  for (const id of await ownerChats()) {
    await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: id, text: `<b>Troya infra</b>\n\n${text}`, parse_mode: "HTML", link_preview_options: { is_disabled: true } }) }).catch(() => {});
  }
}

async function readings() {
  const R = await import("./robinhood.mjs");
  const out = { at: Date.now() };
  // Chainstack: this month's requests (the RPC layer counts every request it sends to a chainstack host)
  const d = await store.readJson(FILE, {});
  // Chainstack counts quota per billing period (the plan started on the 19th: 19 Nov to 19 Dec), not per calendar month
  const anchor = Number(process.env.CHAINSTACK_PERIOD_DAY || 19), now = new Date();
  let pStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), anchor));
  if (pStart > now) pStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, anchor));
  const pEnd = new Date(Date.UTC(pStart.getUTCFullYear(), pStart.getUTCMonth() + 1, anchor));
  const m = pStart.toISOString().slice(0, 10);
  const hits = R.rpcHits ? R.rpcHits() : {};
  const cs = Object.entries(hits).filter(([h]) => /chainstack/.test(h)).reduce((s, [, n]) => s + n, 0);
  const prev = d.csSeen || 0;
  const add = cs >= prev ? cs - prev : cs;                                       // the counter restarts with the server
  const fresh = d.csMonth !== m;
  const used = (fresh ? 0 : d.csUsed || 0) + add;
  const since = fresh || !d.csSince ? Date.now() : d.csSince;                    // counting began (mid-period on 19 Nov)
  const rate = used / Math.max(60_000, Date.now() - since);                      // requests per ms, from what we measured
  out.chainstack = { used, limit: CS_MONTH, pct: pct(used, CS_MONTH), projected: Math.round(used + rate * Math.max(0, pEnd - Date.now())), period: `${m} → ${pEnd.toISOString().slice(0, 10)}` };
  await store.update(FILE, {}, (x) => { x.csMonth = m; x.csUsed = used; x.csSeen = cs; x.csSince = since; return x; });
  // Chainstack answering?
  const cfg = R.CHAINS.robinhood.upstreams.find((u) => /chainstack/.test(u));
  if (cfg) {
    const ok = await R.rpc("robinhood", "eth_blockNumber", [], { only: cfg, timeoutMs: 8000 }).then(() => true).catch(() => false);
    csFails = ok ? 0 : csFails + 1;
    out.chainstackUp = ok;
  }
  // 429s per calling module (the official RPC broker's retries included), and its queue right now
  out.rpc429 = R.rpcThrottles ? R.rpcThrottles() : {};
  if (R.rpcChainstackByModule) out.chainstackByModule = R.rpcChainstackByModule(); // who spends the paid node's requests
  if (R.rpcBroker) out.rpcBroker = R.rpcBroker();
  // Blockscout
  const M = await import("./market.mjs");
  out.blockscout = { key: !!process.env.BLOCKSCOUT_API_KEY, live: M.hasBlockscout() };
  // OpenRouter
  if (process.env.OPENROUTER_API_KEY) {
    const j = await fetch("https://openrouter.ai/api/v1/credits", { headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` }, signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
    if (j?.data) out.openrouter = { left: +(Number(j.data.total_credits) - Number(j.data.total_usage)).toFixed(2) };
  }
  // Pons: a protocol-owner proposal to redirect the $TROYA creator fees (3-day timelock); Troya's model runs on those fees
  const pend = await R.rpc("robinhood", "eth_call", [{ to: "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e", data: "0x9beacf4a" + "1fa81ddaaac83240803b3f2d20595e40edc1a074".padStart(64, "0") }, "latest"], { timeoutMs: 10_000 }).catch(() => null);
  const w = typeof pend === "string" ? pend.slice(2).match(/.{64}/g) || [] : [];
  if (w.length >= 3) out.ponsRedirect = BigInt("0x" + w[0]) === 0n ? null : { to: "0x" + w[0].slice(24), effectiveAt: Number(BigInt("0x" + w[1])) };
  // TroyaFeeRouter: who owns it and what is pending (Xivor, 24 Nov 2026: an ownership transfer is immediate, so the team
  // must hear about any change at once to act inside the 7-day timelock)
  const ROUTER = "0x76d97f6A3b97d856dBC7FaA6E59a892D87C3Ff3B";
  const rc = (data) => R.rpc("robinhood", "eth_call", [{ to: ROUTER, data }, "latest"], { timeoutMs: 10_000 }).catch(() => null);
  const [rOwner, rPendOwner, rCfgEta, rPendRec] = await Promise.all([rc("0x8da5cb5b"), rc("0xe30c3978"), rc("0xac679bf5"), rc("0xaa0d276a")]);
  const addr = (h) => (typeof h === "string" && h.length >= 66 ? "0x" + h.slice(-40).toLowerCase() : null);
  const num = (h) => (typeof h === "string" && h.length >= 66 ? Number(BigInt(h)) : null);
  if (rOwner) out.router = { owner: addr(rOwner), pendingOwner: addr(rPendOwner), configEta: num(rCfgEta), pendingRecipient: addr(rPendRec) };
  // $TROYA market cap (feesplit's hourly median), for the 35K boost promise of 25 Nov 2026
  const fs2 = await fetch(`http://127.0.0.1:${process.env.PORT || 9270}/api/feesplit`, { signal: AbortSignal.timeout(8000) }).then((x) => x.json()).catch(() => null);
  if (fs2?.now?.mcUsd > 0) out.mcUsd = fs2.now.mcUsd;
  // the server
  const mem = Object.fromEntries((await readFile("/proc/meminfo", "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => { const [k, v] = l.split(":"); return [k, parseInt(v) / 1024]; }));
  out.server = { memFreeMb: Math.round(mem.MemAvailable || 0), swapUsedMb: Math.round((mem.SwapTotal || 0) - (mem.SwapFree || 0)) };
  const fs = await statfs("/").catch(() => null);
  if (fs) out.server.diskPct = pct((fs.blocks - fs.bavail) * fs.bsize, fs.blocks * fs.bsize);
  return out;
}

async function tick() {
  if (!store) return;
  try {
    const r = await readings();
    const d = await store.readJson(FILE, {});
    const sent = d.sent || {};
    const alerts = [];
    const add = (key, red, text) => { const last = sent[key] || 0; if (Date.now() - last > (red ? COOL_RED : COOL)) { alerts.push(text); sent[key] = Date.now(); } };
    const c = r.chainstack;
    if (c.pct >= 90) add("cs90", true, `🔴 Kuota Chainstack ${c.pct}% terpakai (${(c.used / 1e6).toFixed(1)} jt dari ${(c.limit / 1e6).toFixed(0)} jt request periode ini). Naikkan ke Pro ($199) atau nyalakan Extra usage, kalau tidak server pindah ke RPC gratis yang lebih lambat saat kuota habis.`);
    else if (c.pct >= 70) add("cs70", false, `🟠 Kuota Chainstack ${c.pct}% terpakai (${(c.used / 1e6).toFixed(1)} jt dari ${(c.limit / 1e6).toFixed(0)} jt). Perkiraan akhir periode ${(c.projected / 1e6).toFixed(1)} jt.`);
    else if (c.used > 200_000 && c.projected > c.limit * 0.95) add("csPace", false, `🟠 Laju pemakaian Chainstack akan melewati kuota periode ini (perkiraan ${(c.projected / 1e6).toFixed(1)} jt dari ${(c.limit / 1e6).toFixed(0)} jt). Belum darurat; pertimbangkan Pro ($199) sebelum habis.`);
    if (csFails >= 2) add("csDown", true, "🔴 Node Chainstack tidak menjawab (2 cek berturut-turut). Troya otomatis pakai RPC cadangan (resmi, dRPC, publicnode), jadi tetap jalan tapi lebih lambat. Cek status.chainstack.com.");
    if (r.blockscout.key && !r.blockscout.live) add("bsDown", true, "🔴 Blockscout terjeda (kredit habis atau kena limit). Jumlah holder pindah ke GeckoTerminal, Owl berhenti, Aegis baca saldo dari chain. Cek dev.blockscout.com: kalau kredit Builder habis, naikkan ke Pro ($199).");
    if (r.openrouter && r.openrouter.left < 20) add("orLow", r.openrouter.left < 5, `${r.openrouter.left < 5 ? "🔴" : "🟠"} Saldo OpenRouter tinggal $${r.openrouter.left}. Council, Arena, dan AI bot TG/X memakainya: isi ulang di openrouter.ai/credits.`);
    // a module the RPC keeps turning away: name it, with how many reads were lost after the retry
    for (const [mod, t] of Object.entries(r.rpc429 || {})) {
      const lost = t.lostHour ?? 0;
      if (lost > RL_LOST_HOUR) add(`rl:${mod}`, lost > RL_LOST_HOUR * 4, `${lost > RL_LOST_HOUR * 4 ? "🔴" : "🟠"} Modul ${mod}: ${lost} bacaan RPC gagal dalam 1 jam terakhir setelah dicoba ulang (batas ${RL_LOST_HOUR}); total penolakan 429 ${t.lastHour}x. Kurangi frekuensi modul itu atau arahkan bacaannya ke node Chainstack.`);
    }
    if (r.ponsRedirect) add(`pons:${r.ponsRedirect.to}:${r.ponsRedirect.effectiveAt}`, true, `🔴 Pons mengajukan pengalihan creator fee $TROYA ke ${r.ponsRedirect.to}, bisa dieksekusi mulai ${new Date(r.ponsRedirect.effectiveAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC. Cek troya.codes/proof#claim-pons-fee-redirect dan hubungi Pons sekarang.`);
    // TroyaFeeRouter changes: the first owner seen is remembered; any new owner, pending owner, pending rule change or
    // pending recipient move is told at once (red), each state once
    if (r.router?.owner) {
      const zero = "0x0000000000000000000000000000000000000000";
      const ro = r.router, known = d.routerOwner || ro.owner;
      if (!d.routerOwner) await store.update(FILE, {}, (x) => { x.routerOwner = ro.owner; return x; });
      const flags = [];
      if (ro.owner !== known) flags.push(`pemilik router BERUBAH ke ${ro.owner} (sebelumnya ${known})`);
      if (ro.pendingOwner && ro.pendingOwner !== zero) flags.push(`ada calon pemilik baru: ${ro.pendingOwner}`);
      if (ro.configEta) flags.push(`ada usulan perubahan aturan, berlaku mulai ${new Date(ro.configEta * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
      if (ro.pendingRecipient && ro.pendingRecipient !== zero) flags.push(`ada usulan memindah penerima fee ke ${ro.pendingRecipient}`);
      const key = flags.join("|");
      if (flags.length && d.routerAlertKey !== key) {
        alerts.push(`🔴 TroyaFeeRouter: ${flags.join("; ")}. Kalau ini bukan dari tim, segera hubungi dev: jeda 7 hari adalah waktu untuk membatalkan atau meminta Pons mengalihkan creator fee (jeda 3 hari).`);
        await store.update(FILE, {}, (x) => { x.routerAlertKey = key; return x; });
      } else if (!flags.length && d.routerAlertKey) await store.update(FILE, {}, (x) => { x.routerAlertKey = ""; return x; });
    }
    // owner, 25 Nov 2026: at a 35K market cap the dev turns on a 30x DexScreener boost (announced in the group and on X);
    // told once, the moment it is reached, so the boost and its receipt go out fast
    if (r.mcUsd >= 35_000 && !d.mc35Told) {
      const mcTxt = "$" + Math.round(r.mcUsd).toLocaleString("en-US");
      alerts.push(`🟢 MC $TROYA sudah ${mcTxt} (target $35K tercapai). Sesuai pengumuman: nyalakan DexScreener boost 30x sekarang, lalu kirim bukti/link-nya ke dev supaya diposting di grup dan X. Bagian staker juga otomatis naik ke 0,5% volume.`);
      await store.update(FILE, {}, (x) => { x.mc35Told = Date.now(); return x; });
    }
    const s = r.server;
    if (s.memFreeMb < 200) add("mem", true, `🔴 RAM server tinggal ${s.memFreeMb} MB. Server bisa melambat atau proses mati: naikkan Hetzner ke 4 GB.`);
    if (s.swapUsedMb > 1500) add("swap", false, `🟠 Server memakai swap ${s.swapUsedMb} MB (RAM kurang). Pertimbangkan naik ke Hetzner 4 GB.`);
    if (s.diskPct > 85) add("disk", s.diskPct > 95, `${s.diskPct > 95 ? "🔴" : "🟠"} Disk server ${s.diskPct}% penuh. Data log dan arsip perlu dibersihkan atau disk diperbesar.`);
    await store.update(FILE, {}, (x) => { x.sent = sent; x.last = r; return x; });
    if (alerts.length) { await tell(alerts.join("\n\n")); console.log(`[infra] alerted: ${alerts.length}`); }
  } catch (e) { console.warn("[infra]", e.message); }
}

export async function register(r, ctx) {
  store = ctx.store;
  setTimeout(() => tick().catch(() => {}), 2 * 60_000);
  setInterval(() => tick().catch(() => {}), TICK).unref();
  r.get("/api/infra", async ({ req }) => {
    const me = String(requireSession(req).address).toLowerCase();
    const admins = String(process.env.X_ADMINS || process.env.TROYA_ADMINS || "").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
    if (!admins.includes(me)) throw new HttpError(403, "Admins only.");
    return (await store.readJson(FILE, {})).last || {};
  }, { weight: 1 });
}
