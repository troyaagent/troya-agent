// F95 Demodocus (V11 Penelope, 30 Nov 2026): Troya Today, one daily edition of Robinhood Chain. Demodocus was the blind
// singer at the Phaeacian court who told the day's story so well that Odysseus wept at his own. Here the story is read
// from data Troya already holds, written by rules, never by a language model, so every line has a number behind it:
//   · the market: Robinhood Chain's 24-hour volume, the busiest coins, the biggest moves among coins with real liquidity,
//     and how many coins were born
//   · Troya Check: how many coins were checked, what Check Watch saw change on chain, and yesterday's checks graded by
//     their price 24 hours later (the same grading /api/proof/accuracy counts)
//   · the Record: Sentry calls whose 24 hours ended in the day, how many went up
//   · $TROYA itself: the burn read on chain, what is staked, its own day on the market
// An edition is written once a day just after 00:00 UTC for the day that ended (data/demodocus/YYYY-MM-DD.json) and never
// rewritten (only in the first two hours after midnight UTC, since the market numbers are read live). Before the first
// edition, /api/today answers a draft of the last 24 hours, marked as a draft. A figure later found wrong is not quietly
// replaced: it is withdrawn in the edition with the reason (market.withdrawn), as on 13 Dec 2026 when the chain total
// turned out to count copycat pools that reported fabricated volume (fixed in market.mjs the same day).
//   GET /api/today              the latest edition (or today's draft)      GET /api/today/:date   one edition
//   GET /api/today/:date/text   the edition as plain text, to paste into any AI assistant (Copy for AI)
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "./api.mjs";

const TROYA = "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074";
const DAY = 86_400_000;
const MIN_LIQ = 5_000, MIN_VOL = 1_000, WASH_MIN_VOL = 100_000;
const lc = (s) => String(s || "").toLowerCase();
const usd = (n) => (n == null ? "–" : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`);
const pct = (n) => (n == null ? "–" : `${n > 0 ? "+" : ""}${Number(n).toFixed(1)}%`);
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
let store = null, dir = null, draftMemo = { at: 0, v: null };

async function build(endAt) {
  const from = endAt - DAY;
  const [M, C, W, R] = await Promise.all([import("./market.mjs"), import("./check.mjs"), import("./checkwatch.mjs"), import("./record.mjs")]);
  const [byVol, byChange, newest] = await Promise.all([
    M.getRobinhoodTokens({ cat: "all", sort: "volume", dir: "desc", limit: 60, tradable: 1 }).catch(() => null),
    M.getRobinhoodTokens({ cat: "all", sort: "change", dir: "desc", limit: 100, tradable: 1 }).catch(() => null),
    M.getRobinhoodTokens({ cat: "all", sort: "newest", dir: "desc", limit: 100, tradable: 0 }).catch(() => null),
  ]);
  // likely wash trading (16 Dec 2026, owner's choice: label it, keep it in the total): a coin whose "liquidity" is nearly
  // its whole market cap (almost all its supply parked in its own pool, valued at its own price) and whose day's volume is
  // larger than that liquidity. 14 and 15 Dec: "Claude" and "Paper", new v4 pools of 99B tokens against ~$99K USDG,
  // $10.5M and $22.2M a day with buys matching sells, up to 31% of the chain's volume
  const washy = (t) => (t.mcapUsd || 0) > 0 && (t.liquidityUsd || 0) >= 0.9 * t.mcapUsd
    && (t.volume24hUsd || 0) >= (t.liquidityUsd || 0) && (t.volume24hUsd || 0) >= WASH_MIN_VOL;
  const coin = (t) => ({ address: t.address, symbol: t.symbol, launchpad: t.launchpad || null, priceUsd: t.priceUsd, change24h: t.change24h, volume24hUsd: t.volume24hUsd, liquidityUsd: t.liquidityUsd, mcapUsd: t.mcapUsd, ...(washy(t) ? { likelyWash: true } : {}) });
  // a move counts only on a coin at least a day old (a newborn's "24h change" starts from its launch price), with real
  // liquidity and volume, under 1,000% (beyond that it is a thin pool or a bad price read), one coin per ticker (copies of a
  // ticker are left out, the one with the most liquidity stays)
  const real = (t) => !t.stock && (t.liquidityUsd || 0) >= MIN_LIQ && (t.volume24hUsd || 0) >= MIN_VOL && t.change24h != null
    && Math.abs(t.change24h) <= 1000 && (t.createdAt || 0) > 0 && t.createdAt <= endAt - DAY;
  const busiest = (byVol?.tokens || []).filter((t) => !t.stock).slice(0, 5).map(coin);
  const washUsd = (byVol?.tokens || []).filter((t) => !t.stock && washy(t)).reduce((s, t) => s + (t.volume24hUsd || 0), 0);
  const bySym = new Map();
  for (const t of [...(byChange?.tokens || []), ...(byVol?.tokens || [])].filter(real)) { const k = lc(t.symbol); const h = bySym.get(k); if (!h || (t.liquidityUsd || 0) > (h.liquidityUsd || 0)) bySym.set(k, t); }
  const movers = [...bySym.values()];
  const up = movers.filter((t) => t.change24h > 0).sort((a, b) => b.change24h - a.change24h).slice(0, 3).map(coin);
  const down = movers.filter((t) => t.change24h < 0).sort((a, b) => a.change24h - b.change24h).slice(0, 3).map(coin);
  const bornList = (newest?.tokens || []).filter((t) => (t.createdAt || 0) >= from && (t.createdAt || 0) < endAt);
  const born = bornList.length, bornCapped = born >= (newest?.tokens || []).length && born >= 100;

  // Troya Check: checks made, changes seen, yesterday's checks graded
  const rows = store ? await store.readJson("checks.json", []).catch(() => []) : [];
  const checked = rows.filter((x) => x.kind === "coin" && x.at >= from && x.at < endAt);
  const graded = rows.filter((x) => x.kind === "coin" && x.score != null && x.track?.status === "graded" && x.track.gradedAt >= from && x.track.gradedAt < endAt && x.track.result);
  const alive = (x) => ["up", "down"].includes(x.track.result);
  const hi = graded.filter((x) => x.score >= 50), lo = graded.filter((x) => x.score < 50);
  const changes = (W.recentChanges ? W.recentChanges(30, 2) : []).filter((e) => e.at >= from && e.at < endAt).slice(0, 8)
    .map((e) => ({ address: e.address, symbol: e.symbol || null, text: e.text, before: e.before ?? null, after: e.after ?? null }));

  // the Record: Sentry calls whose first 24 hours ended inside this day
  const rec = await R.recordView({ limit: 400 }).catch(() => null);
  const due = (rec?.calls || []).filter((c) => c.kind === "call" && c.at + DAY >= from && c.at + DAY < endAt && c.change24h != null);
  const ups = due.filter((c) => c.change24h > 0);
  const bestCall = due.slice().sort((a, b) => (b.peakX || 0) - (a.peakX || 0))[0] || null;

  // $TROYA
  const [burn, stake] = await Promise.all([
    import("./proof.mjs").then((m) => (m.burnView ? m.burnView() : null)).catch(() => null),
    import("./stake.mjs").then((m) => m.stakeStats()).catch(() => null),
  ]);
  const troya = (byVol?.tokens || []).concat(byChange?.tokens || []).find((t) => lc(t.address) === lc(TROYA))
    || (M.getRobinhoodToken ? (await M.getRobinhoodToken(TROYA).catch(() => null))?.token || null : null);

  const v = {
    edition: ymd(from + DAY / 2), from, to: endAt, writtenAt: Date.now(),
    market: { volume24hUsd: byVol?.volume24hUsd ?? null, busiest, washUsd: Math.round(washUsd), up, down, born, bornCapped, rule: `moves count only coins at least a day old with ${usd(MIN_LIQ)}+ liquidity and ${usd(MIN_VOL)}+ volume, under 1,000%, one per ticker; stock tokens are left out`,
      washRule: `"likely wash trading": liquidity at least 90% of the market cap (nearly the whole supply in its own pool) and a day's volume above that liquidity and above ${usd(WASH_MIN_VOL)}; still counted in the total` },
    checks: { made: checked.length, coins: new Set(checked.map((x) => lc(x.address))).size, changes,
      graded: { coins: graded.length, hi: hi.length, hiAlive: hi.filter(alive).length, lo: lo.length, loAlive: lo.filter(alive).length } },
    record: { due: due.length, up: ups.length, best: bestCall ? { symbol: bestCall.symbol, token: bestCall.token, peakX: bestCall.peakX, change24h: bestCall.change24h, post: bestCall.post || null } : null },
    troya: { burned: burn?.burnedWhole ?? null, burnedPct: burn?.pctOfMinted ?? null, staked: stake?.totalStaked ?? null, stakedPct: stake?.pctOfSupplyStaked ?? null, stakers: stake?.stakers ?? null,
      change24h: troya?.change24h ?? null, mcapUsd: troya?.mcapUsd ?? null, volume24hUsd: troya?.volume24hUsd ?? null },
  };
  v.lines = linesOf(v);
  return v;
}

// the edition in plain sentences, every number from the fields above
function linesOf(v) {
  const m = v.market, c = v.checks, g = c.graded, r = v.record, t = v.troya;
  const name = (x) => `$${x.symbol}`;
  const out = [];
  const led = m.busiest.slice(0, 3).map((x) => `${name(x)} (${usd(x.volume24hUsd)}${x.likelyWash ? ", likely wash trading" : ""})`).join(", ");
  if (m.volume24hUsd == null && m.withdrawn) out.push(`Robinhood Chain's 24-hour volume for this day is withdrawn: ${m.withdrawn}.${led ? ` Busiest coins: ${led}.` : ""}`);
  else {
    out.push(`Robinhood Chain traded ${usd(m.volume24hUsd)} in 24 hours${led ? `, led by ${led}` : ""}.`);
    if (m.washUsd > 0) out.push(`${usd(m.washUsd)} of it came from coins that look like wash trading: nearly their whole supply sits in their own pool, and the day's volume was bigger than that pool.`);
  }
  if (m.up.length) out.push(`Biggest moves up: ${m.up.map((x) => `${name(x)} ${pct(x.change24h)}`).join(", ")}.`);
  if (m.down.length) out.push(`Biggest moves down: ${m.down.map((x) => `${name(x)} ${pct(x.change24h)}`).join(", ")}.`);
  out.push(`${m.born}${m.bornCapped ? "+" : ""} new coin${m.born === 1 ? "" : "s"} appeared on the board.`);
  out.push(`Troya Check read ${c.coins} coin${c.coins === 1 ? "" : "s"} (${c.made} check${c.made === 1 ? "" : "s"}).${c.changes.length ? ` Check Watch saw ${c.changes.length} change${c.changes.length === 1 ? "" : "s"} on chain, the first: ${c.changes[0].symbol ? `$${c.changes[0].symbol}` : c.changes[0].address.slice(0, 10)}: ${c.changes[0].text}.` : ""}`);
  if (g.coins) out.push(`Checks graded 24 hours later: ${g.hiAlive} of ${g.hi} coins scored 50+ still trade; ${g.loAlive} of ${g.lo} scored under 50 do.`);
  if (r.due) out.push(`Sentry calls whose first day ended: ${r.up} of ${r.due} were up after 24 hours${r.best?.peakX ? `; the best peaked at ${r.best.peakX.toFixed(2)}x ($${r.best.symbol})` : ""}.`);
  out.push(`$TROYA: ${t.burned != null ? `${Number(t.burned).toLocaleString("en-US")} burned (${t.burnedPct}% of supply)` : "burn unread"}, ${t.staked != null ? `${Math.round(t.staked).toLocaleString("en-US")} staked by ${t.stakers} wallets` : "stake unread"}${t.change24h != null ? `, ${pct(t.change24h)} on the day at ${usd(t.mcapUsd)} market cap` : ""}.`);
  return out;
}

async function saved(date) { try { return JSON.parse(await readFile(join(dir, "demodocus", `${date}.json`), "utf8")); } catch { return null; } }
async function dates() { try { return (await readdir(join(dir, "demodocus"))).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort().reverse(); } catch { return []; } }

async function writeDue() {
  if (!dir) return;
  const end = Math.floor(Date.now() / DAY) * DAY;          // today 00:00 UTC: yesterday's edition is due
  const date = ymd(end - 1);
  // the market numbers are read live, so an edition is only written in the first two hours after midnight UTC; a day the
  // server missed stays missing rather than being written later with numbers from another moment
  if (Date.now() - end > 2 * 3600_000) return;
  if (await saved(date)) return;
  const v = await build(end);
  await mkdir(join(dir, "demodocus"), { recursive: true });
  await writeFile(join(dir, "demodocus", `${date}.json`), JSON.stringify(v, null, 1));
  console.log(`[demodocus] edition ${date} written`);
}

const textOf = (v) => `Troya Today, ${v.edition}${v.draft ? " (draft: the last 24 hours)" : ""}, Robinhood Chain\n\n${v.lines.map((l) => `- ${l}`).join("\n")}\n\nRead from Troya's market board, Troya Check, Check Watch, the Record and the chain. Data, not advice. https://troya.codes/today`;

export async function register(r, ctx) {
  store = ctx.store; dir = ctx.dataDir;
  const latest = async () => {
    const d = (await dates())[0];
    if (d) return { ...(await saved(d)), archive: (await dates()).slice(0, 30) };
    if (!draftMemo.v || Date.now() - draftMemo.at > 10 * 60_000) draftMemo = { at: Date.now(), v: { ...(await build(Date.now())), draft: true } };
    return { ...draftMemo.v, archive: [] };
  };
  r.get("/api/today", () => latest(), { weight: 2, perMin: 30 });
  r.get("/api/today/:date/text", async ({ params }) => {
    const v = params.date === "latest" ? await latest() : await saved(String(params.date));
    if (!v) throw new HttpError(404, "No edition for that date.");
    return { text: textOf(v) };
  }, { weight: 1, perMin: 30 });
  r.get("/api/today/:date", async ({ params }) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(params.date))) throw new HttpError(400, "Date as YYYY-MM-DD.");
    const v = await saved(params.date);
    if (!v) throw new HttpError(404, "No edition for that date.");
    return v;
  }, { weight: 1 });
  if (process.env.DEMODOCUS === "0") return;
  setTimeout(() => writeDue().catch((e) => console.warn("[demodocus]", e.message)), 120_000).unref?.();
  setInterval(() => writeDue().catch((e) => console.warn("[demodocus]", e.message)), 15 * 60_000).unref?.();
}

export const _test = { build, linesOf, textOf, setStore: (s, d) => { store = s; dir = d; } };
