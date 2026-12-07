// Troya Check (phase 1, 26 Nov 2026): one 0–100 score for a Robinhood Chain coin, with the three reasons that moved it most,
// each with its evidence. Asked on X ("@Troyaagent check 0x…" / "check $TICKER", or "@Troyaagent check" under a post that
// carries a contract), in Telegram (/check 0x…) and on the web (troya.codes/check). Every check made is kept for the public
// dashboard (troya.codes/check): recent checks and this week's boards.
//
// Troya Check measures nothing new. It reads the modules that already do, through their caches:
//   Troya Gate     badge.mjs badgeResult → sentry.checkLaunch → robinhood.gateCheck (a 0.01 ETH simulated buy and a test sell),
//                  memoised 10 minutes; its lines also carry Ring Radar's launch ring and the dev side wallets
//   Ring Radar     ringradar.mjs ringCheck (read only when the Gate already asked it, so it is a cache hit)
//   Dev side       the Gate's "Dev side wallets" line (devlinks.mjs), with the latest dev-side sale from devLinksCached
//   Holders        assay.mjs (The Assay: dev, top wallets, bundles, clusters, wash trades, funders)
//   Market         market.mjs getRobinhoodToken (liquidity, holders), nameClash (other contracts on the same ticker)
//   Age            tokenage.mjs bornAt (the token's creation block)
//   Weak spot      heel.mjs (the single worst finding across all of the above, ranked in code)
// The score is computed here, in code, from those reads (WEIGHTS and CAPS below; never by a model). A part that could not be
// read is shown as "not read" and left out of the score, never filled in. Tokenized stocks and majors are named as such and
// not scored like launches. It never calls a coin safe and never tells anyone to buy.
//
//   GET /api/check/:address           run the check (or return it from the 10-minute cache)
//   GET /api/check                    recent checks + this week's boards (safest, most red flags, most checked)
//   GET /api/check/:address/card.png  the 1200 × 630 card X and Telegram show for troya.codes/check/<address>
//   page /check/<address>             server.mjs serves public/check.html with this coin's link preview (renderPage)
//   page /check                       the dashboard (same file, no address)
//   Claims         checkclaims.mjs (phase 2): what the coin's website and X posts claim (liquidity locked, renounced, tax,
//                  supply, burn, audit, team, live product, listing, partner), each proven, contradicted or unverified
// Phase 2 also grades every tracked check later, as fates.mjs grades launches (GET /api/check/record), and X and Telegram
// wait for a fuller read before they answer (checkForChat).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { themisOf } from "./themis.mjs";   // V11 Themis: the signed right of reply on each check page
import { getAddress, isAddress } from "ethers";
import { HttpError } from "./api.mjs";

const SITE = "https://troya.codes";
const EXPLORER = "https://robinhoodchain.blockscout.com";
const HERE = fileURLToPath(new URL(".", import.meta.url));
const FILE = "checks.json";                       // every check made: { address, symbol, kind, score, label, reasons, at, via, by }
const MAX_ROWS = 3000;
const TTL = 10 * 60_000, TTL_PARTIAL = 60_000;
const WAIT_MS = Math.max(4000, Number(process.env.CHECK_WAIT_MS) || 22_000);   // how long one check waits for its sources
const PAGE_WAIT_MS = 3000;                        // a crawler waits a few seconds for the page; the check keeps running after
const CARD_WAIT_MS = 20_000;                      // the card may wait longer for a check already under way
const MAX_RUNNING = 3;                            // fresh checks computed at once; others queue
const WEEK = 7 * 86400_000;
const lc = (s) => String(s || "").toLowerCase();
const short = (a) => (a ? `${String(a).slice(0, 6)}…${String(a).slice(-4)}` : "?");
const noDot = (s) => String(s || "").trim().replace(/[.\s]+$/, "");
const cap1 = (s) => String(s || "").replace(/^./, (c) => c.toUpperCase());
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
// a coin's symbol as its creator typed it: no control or invisible characters, short (it is untrusted text everywhere)
const cleanSym = (s) => String(s || "").replace(/^\$/, "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, "").replace(/[<>@]/g, "").trim().slice(0, 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());
const within = (p, ms, v = null) => Promise.race([Promise.resolve(p).catch(() => v), sleep(ms).then(() => v)]);
let store = null;

/* ---------- how the score is made ---------- */
// Each part gives a value from 0 to 1. score = 100 × Σ(weight × value) / Σ(weight of the parts that were read), then the
// lowest cap that applies. The weights add up to 100 when every part is read.
// contract powers joined on 27 Nov (an X user: "mint authority? otherwise it's a vibe number"): 10, taken from the parts that
// say least about getting out (liquidity and holders 9 → 5, Heel 4 → 2: it re-ranks the others, same ticker 4 → 3, age 4 → 3,
// claims 10 → 8)
export const WEIGHTS = { gate: 27, ring: 14, devside: 14, holders: 14, powers: 10, market: 5, heel: 2, clash: 3, age: 3, claims: 8 };
// the scoring method's version: bump it with a line whenever weights or caps change, so old and new scores can be told apart
export const METHOD = { version: "v4", note: "v4, 29 Nov 2026: rebuilt for accuracy after an audit of 90 checked coins (86 sat exactly on a cap): a warning no longer caps at 74, only a red flag in the Gate, Ring Radar, the dev side, the holders, contract powers or a ticker copy does; dev selling, wash trading and a fee setter cost points instead of capping; a capped coin keeps its place under the cap instead of sitting on it; new caps for dead and thin liquidity (under $100: 20, under $1k: 40, under $5k: 60), under 24 hours old (60) and insiders (50%+: 30, 30%+: 50); fees are graded (10-25%: 40, 25-50%: 25, over 50% or no sell: 15); a busy node or API is unread, never a fail; holder contracts are judged by who filled them. v3, 28 Nov 2026: liquidity-pulled cap 35 (a non-Pons pool whose liquidity fell 90% or more from its high, as Check Watch reads it; lifted once half of it is back). v2, 27 Nov 2026: Contract powers added (10 points; caps 40 mint, 45 blacklist/pause/trading, 60 upgradeable proxy), other weights rebalanced. v1, 26 Nov 2026: first public weights." };
export const CAPS = {
  gateFail: 15,       // the Gate failed a check that decides a buy: the test sell, the exact swap, the transfer tax or the fees
  ringRed: 20,        // Ring Radar: a rigged launch pattern
  noRoute: 25,        // the Gate finds no route to buy it at all
  lpPulled: 25,       // The Assay: the dev pulled liquidity
  liqPulled: 35,      // Check Watch: a non-Pons pool lost 90%+ of its liquidity from its high (a Pons pool is locked, never capped here)
  devsideFail: 30,    // the dev and the wallets tied to it hold most of it or are selling now (the Gate blocks the buy)
  noSellRoute: 40,    // a buy works, but no route sells it back (on Troya or through KyberSwap)
  claimFalse: 35,     // the project claims liquidity locked, renounced, a tax, a supply or a burn that the chain contradicts
  thinFail: 45,       // the pool is too thin for a 0.01 ETH buy (price impact or depth failed)
  gateNotRead: 60,    // the Gate could not run: nothing shows it can be sold back
  unread: 74,         // the Gate, Ring Radar, the dev side or The Assay is still unread: never "No major flags" without them
  powersMint: 40,     // an active owner can mint more of it
  powersTrap: 45,     // an active owner can blacklist wallets, pause transfers or switch trading off
  powersUpgrade: 60,  // an upgradeable proxy with a live admin or owner: the code itself can be changed
  flagged: 74,        // a part read badly, or a reason shown is a warning: never "No major flags" over a serious line (MOW 85, PONS 88)
  // v4 (29 Nov 2026): dev selling, wash trading and a fee setter moved to PENALTIES below
  liqDead: 20,        // under $100 of real liquidity: nothing to sell into
  liqTiny: 40,        // under $1k of real liquidity
  liqThin: 60,        // under $5k: selling even a few hundred dollars moves the price hard (VEIL read 92 on $3k of liquidity)
  tooEarly: 60,       // under 24 hours old: too early to call it clean (larpcheck reads such coins as "too early" / neutral)
  lpUnlocked: 50,     // the dev still controls a Uniswap pool's liquidity (its own v3/v4 position, or most of a v2 LP token)
  insidersMost: 30,   // the dev side (with what it parked in contracts) holds 50%+ of the supply
  insidersMany: 50,   // 30%+
  feeVeryHigh: 25,    // 25-50% lost on a buy and sell
  feeHigh: 40,        // 10-25%
};
// v4: the soft lines that used to cap at 74 or 60 now cost points (the audit: one warning flattened raw scores of 78-97 to 74)
export const PENALTIES = { devSoldSome: 12, devSold: 18, devSoldBoth: 25, washHigh: 10, washVeryHigh: 20, powersFees: 10, concentrated: 8 };
// these Assay flags are counted once, as the penalties above, never again as a red flag that caps (PONS: wash cost 20 points and
// then scaled the score by 0.74 on top, 90 → 52 against larpcheck's 72)
const PENALIZED_FLAGS = new Set(["wash", "dev-sold"]);
// a red flag in one of these parts caps the number at 74 (never "No major flags"); a warning in any part only costs its points.
// Liquidity, age, claims and Heel never cap by tone: they have their own explicit caps where it matters
const FLAG_PARTS = new Set(["gate", "ring", "devside", "holders", "powers", "clash"]);
// enough read to give a number: 35 of the weight with the Gate among it (the Gate plus liquidity is 36), or 45 without it.
// A non-Pons coin has no Ring Radar or dev-side reading, so a flat 45 left it unscored whenever The Assay was still reading
// (HOOKR, Ibex in the 27 Nov calibration). The unread cap (74) still keeps such a score out of "No major flags".
const MIN_READ_WITH_GATE = 35, MIN_READ_WEIGHT = 45;
const CORE_PARTS = ["gate", "ring", "devside", "holders"];
export const BANDS = [
  { min: 75, label: "No major flags", tone: "good" },
  { min: 50, label: "Some flags", tone: "warn" },
  { min: 25, label: "Risky", tone: "risky" },
  { min: 0, label: "Red flags", tone: "bad" },
];
export const bandOf = (score) => (score == null ? null : BANDS.find((b) => score >= b.min));
export const NAMES = { gate: "Troya Gate", ring: "Ring Radar", devside: "Dev side wallets", holders: "Holders (The Assay)", market: "Liquidity and holders", heel: "Weak spot (Heel)", clash: "Same ticker", age: "Token age", claims: "Website and X claims", powers: "Contract powers" };

const links = {
  gate: (A) => ({ label: "Gate page", href: `/agent#/gate/${A}` }),
  heel: (A) => ({ label: "Heel", href: `/agent#/heel/${A}` }),
  token: (A) => ({ label: "Token page", href: `/agent#/token/${A}` }),
  tx: (h, label = "Transaction") => ({ label, href: `${EXPLORER}/tx/${h}` }),
  holders: (A) => ({ label: "Holders on Blockscout", href: `${EXPLORER}/token/${A}?tab=holders` }),
  explorer: (A) => ({ label: "Blockscout", href: `${EXPLORER}/token/${A}` }),
  dex: (A) => ({ label: "DexScreener", href: `https://dexscreener.com/robinhood/${lc(A)}` }),
};

function part(key, extra = {}) {
  return { key, name: NAMES[key], weight: WEIGHTS[key], status: "scored", value: null, tone: "good", summary: "", short: null, evidence: [], links: [], cap: null, ...extra };
}
const notRead = (p, why) => Object.assign(p, { status: "not read", value: null, tone: "grey", summary: why });
const notApplicable = (p, why) => Object.assign(p, { status: "n/a", value: null, tone: "grey", summary: why });
const toneOf = (v) => (v >= 0.8 ? "good" : v >= 0.35 ? "warn" : "bad");
const score = (p, v, summary, extra = {}) => Object.assign(p, { value: Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000, tone: toneOf(v), summary, ...extra });

/* ---------- plain words ---------- */
// The modules write for analysts ("0x1890…ebff handed coins to 199 wallets that together hold 100.0%"). The reasons people read
// on the page, the card, X and Telegram say the same facts in one clear clause each. Numbers are kept exactly.
const pctW = (v) => `${String(Number(v).toFixed(1)).replace(/\.0$/, "")}%`;
const PLAIN = [
  [/the dev and the wallets tied to it sold (\d+(?:\.\d+)?)% of the coins they received \(the dev wallet itself (\d+(?:\.\d+)?)%\)/gi,
    (m, a, b) => `${Number(a) >= 99.5 ? "wallets linked to the dev have sold everything they got" : `wallets linked to the dev have sold ${pctW(a)} of what they got`}; ${Number(b) === 0 ? "the dev wallet itself hasn't sold any" : `the dev wallet itself sold ${pctW(b)} of its coins`}`],
  [/(0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}) \(the dev\) handed coins to (\d+) wallets that together hold (\d+(?:\.\d+)?)%/g, (m, w, n, x) => `the dev spread coins to ${n} wallets, and together they hold ${pctW(x)} of the supply`],
  [/(0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}) handed coins to (\d+) wallets that together hold (\d+(?:\.\d+)?)%/g, (m, w, n, x) => `one wallet (${w}) spread coins to ${n} others, and together they hold ${pctW(x)} of the supply`],
  [/the dev wallet sold (\d+(?:\.\d+)?)% of the coins it received/gi, (m, a) => (Number(a) >= 99.5 ? "the dev has sold all of its coins" : `the dev has sold ${pctW(a)} of its coins`)],
  [/the dev wallet holds (\d+(?:\.\d+)?)% of the supply/gi, (m, a) => `the dev still holds ${pctW(a)} of the supply`],
  [/wallets that bought in the first 30 seconds \((\d+)\) still hold (\d+(?:\.\d+)?)% of the supply/gi, (m, n, x) => `${n} wallets that bought in the first 30 seconds still hold ${pctW(x)} of the supply`],
  [/the dev wallet removed liquidity worth (\d+(?:\.\d+)?)% of the supply from a pool/gi, (m, a) => `the dev pulled liquidity worth ${pctW(a)} of the supply`],
  [/the dev wallet sent coins to (\d+) other wallets \((\d+(?:\.\d+)?)% of the supply\)/gi, (m, n, a) => `the dev sent ${pctW(a)} of the supply to ${n} other wallets`],
  [/(\d+) wallets that buy and sell the same amounts \(bots or wash trading\) made (\d+(?:\.\d+)?)% of all trades(?:: the volume looks bigger than real demand)?/gi, (m, n, x) => `${pctW(x)} of all trades come from ${n} wallets trading the same amounts back and forth (bots or wash trading)`],
  [/the 10 biggest wallets hold (\d+(?:\.\d+)?)% of the supply/gi, (m, a) => `the 10 biggest wallets hold ${pctW(a)} of the supply`],
];
export function plainText(s) {
  let t = String(s || "");
  for (const [re, fn] of PLAIN) t = t.replace(re, fn);
  // a rewritten clause that opens a sentence starts with a capital
  return t.replace(/(^|[.:!?]\s+)([a-z])/g, (m, a, b) => a + b.toUpperCase());
}
/** The dev side in one sentence, from devlinks' own numbers (linked wallets, what they hold, what they sold). */
export function devsideSentence(dl) {
  const n = dl?.linked?.count, ds = dl?.devSide;
  if (n == null || !ds) return null;
  const hold = n ? `${n} wallet${n === 1 ? " is" : "s are"} linked to the dev and hold${n === 1 ? "s" : ""} ${pctW(dl.linked.holdsPct || 0)} of the supply` : "No wallets linked to the dev were found";
  const dev = ds.devHoldsPct >= 0.01 ? `the dev itself holds ${pctW(ds.devHoldsPct)}` : null;
  const sold = ds.soldPct > 0 ? (ds.soldOfGotPct >= 99.5 ? "the dev side has sold everything it got" : `the dev side has sold ${pctW(ds.soldOfGotPct)} of what it got`) : null;
  return `${[hold, dev, sold].filter(Boolean).join("; ")}.`;
}

/* ---------- the parts ---------- */
const CORE = ["route", "impact", "depth", "fee", "sim", "sell", "tax"];
const TRANSIENT = /\b(busy|timed? ?out|timeout|rate.?limit|429|50[234]|ECONN\w*|ENOTFOUND|EAI_AGAIN|socket|could not reach|upstream|try again|temporarily|unavailable)\b/i;
const NO_SELL_ROUTE = /no route to sell it back/i;
const EMPTY_CURVE = /holds no buyers|too little/i;

export function gatePart(g, A) {
  const p = part("gate", { links: [links.gate(A), { label: "Raw result (JSON)", href: `/api/badge/${A}` }] });
  if (!g) return notRead(p, "Not read: the simulated buy and test sell did not finish in time. Open the Gate page to run it.");
  const checks = Array.isArray(g.checks) ? g.checks : [];
  if (!checks.length || g.verdict === "error") return notRead(p, `Not read: the Gate could not run just now${g.error ? ` (${noDot(String(g.error).slice(0, 120))})` : ""}.`);
  const core = checks.filter((c) => CORE.includes(c.key));
  p.evidence = core.map((c) => ({ label: c.label, status: c.status, text: noDot(c.detail) }));
  p.checkedAt = g.checkedAt || null;
  const curve = !!g.curve;
  // the failing check that matters most (fees and the sell side before the route, the route before depth), not the first
  // listed: GREM read "impact 89%" first while its fee was 85% (impact includes the fee), so it was called a thin pool
  const RANK_FAIL = { sell: 0, sim: 1, tax: 2, fee: 3, route: 4, depth: 5, impact: 6 };
  const fails = core.filter((c) => c.status === "fail" && !(curve && c.key === "depth")).sort((a, b) => (RANK_FAIL[a.key] ?? 9) - (RANK_FAIL[b.key] ?? 9));
  let fail = fails[0] || null;
  // a check that failed because a node or an API was busy is no reading at all: not read, never a cap (HOOKR flipped 60 → 25
  // on the route; QHOOKS flipped 74 → 15 on "the exact swap fails when simulated. KyberSwap is busy", 28 Nov 2026)
  if (fail && TRANSIENT.test(fail.detail || "")) return notRead(p, `Not read: the ${fail.key === "route" ? "route" : lc(fail.label || "check")} could not be read just now (${noDot(String(fail.detail).slice(0, 120))}).`);
  const sell = core.find((c) => c.key === "sell");
  const noSell = sell?.status === "warn" && NO_SELL_ROUTE.test(sell.detail || "");
  p.noSellRoute = noSell;
  if (fail) {
    const d = noDot(fail.detail).replace(/^(\S+%)\s*\(([^()]+)\)$/, "$1, $2");
    if (fail.key === "route") return score(p, 0, `Blocked: Troya finds no route to buy it (${d}).`, { cap: { at: CAPS.noRoute, why: "the Gate finds no route to buy it" }, short: "Troya finds no route to buy it." });
    // "too thin" only on a real depth reading under the floor; a high price impact over a deep pool is said as it is, no cap
    if (fail.key === "depth") return score(p, 0.2, `Blocked: the pool is too thin for a 0.01 ETH buy (only ${d} on the ETH side).`, { cap: { at: CAPS.thinFail, why: "the pool is too thin for a small buy" }, short: `The pool is too thin for even a small buy (${d}).` });
    if (fail.key === "impact") { const depth = core.find((c) => c.key === "depth"); return score(p, 0.3, `A 0.01 ETH buy would move the price ${d}${depth?.status === "pass" ? `, although the pool reads ${noDot(depth.detail)} deep` : ""}. Troya will not offer that buy.`, { short: `A small buy would move the price ${d}.` }); }
    p.notSellable = fail.key === "sell" || fail.key === "sim";
    // fees and taxes are graded (v4): 20% is costly, not a honeypot (JIMMY read 15 like an unsellable coin)
    if (fail.key === "fee" || fail.key === "tax") {
      const pctLost = Number((/(\d+(?:\.\d+)?)\s*%/.exec(String(fail.detail || "")) || [])[1]);
      if (pctLost > 0 && pctLost < 50) {
        const at = pctLost >= 25 ? CAPS.feeVeryHigh : CAPS.feeHigh;
        const what = fail.key === "tax" ? `too much is lost on every transfer (${d})` : `fees and taxes are high (${d})`;
        return score(p, pctLost >= 25 ? 0.15 : 0.35, `Blocked: ${what}.`, { cap: { at, why: `the Gate failed: ${what}` }, short: `${cap1(what)}.` });
      }
    }
    const what = { sell: "the test sell failed, so it could not be sold back", sim: "the exact swap fails when simulated", tax: `too much is lost on every transfer (${d})`, fee: `fees and taxes are too high (${d})` }[fail.key] || `${lc(fail.label)} failed`;
    return score(p, 0, `Blocked: ${what}.${fail.key === "sell" || fail.key === "sim" ? ` ${d}.` : ""}`, { cap: { at: CAPS.gateFail, why: `the Gate failed: ${what}` }, short: `${cap1(what)}.` });
  }
  if (noSell) return score(p, 0.1, "A buy goes through, but Troya finds no route to sell it back, on Troya or through KyberSwap. You may only be able to sell on the launchpad's own site.", { cap: { at: CAPS.noSellRoute, why: "a buy works but no route sells it back" }, short: "You can buy it but there's no route to sell it back." });
  if (g.word === "untestable" || (sell?.status === "skip" && EMPTY_CURVE.test(sell.detail || ""))) return score(p, 0.5, "Not testable yet: the curve holds no buyers' ETH, so the test sell has nothing to sell against.", { short: "Nobody has bought yet, so a sell back can't be tested." });
  const W = { sell: 0.4, tax: 0.45, fee: 0.6, depth: 0.7, impact: 0.75, sim: 0.6, route: 0.6 };
  const warns = core.filter((c) => c.status === "warn");
  if (warns.length) {
    const worst = warns.reduce((a, c) => ((W[c.key] ?? 0.6) < (W[a.key] ?? 0.6) ? c : a));
    return score(p, W[worst.key] ?? 0.6, `Passed with notes. ${worst.label}: ${noDot(worst.detail)}.`, { short: `The Gate passed it with a note: ${lc(worst.label)}.` });
  }
  const sold = sell?.status === "pass" ? "a test sell went back through" : "nothing failed";
  return score(p, 1, `Passed: a simulated 0.01 ETH buy succeeded and ${sold}${core.find((c) => c.key === "tax" && c.status === "pass") ? ", with no transfer tax" : ""}.`, { short: "The Gate's simulated buy and test sell both went through." });
}

export function ringPart(g, r, A) {
  const p = part("ring", { links: [links.gate(A)] });
  const line = (g?.checks || []).find((c) => c.key === "ring");
  if (!g?.checks?.length && !(r?.verdict && r.verdict !== "unknown")) return notRead(p, "Not read: it is read with the Gate, which did not finish.");
  if (r?.verdict === "unknown") return notApplicable(p, `Not a Pons launch Ring Radar can read${r.reasons?.[0] ? ` (${noDot(r.reasons[0]).replace(/^./, (c) => c.toLowerCase())})` : ""}.`);
  if (!r && line?.status === "warn" && /still reading/i.test(line.detail || "")) return notRead(p, "Not read yet: Ring Radar is still reading this launch. Check again in a minute.");
  const verdict = r?.verdict && r.verdict !== "unknown" ? r.verdict : line ? (line.status === "fail" ? "red" : line.status === "warn" ? "amber" : "clear") : null;
  if (!verdict) return notApplicable(p, "Not a Pons launch Ring Radar can read (it reads Pons launches up to about 2 days back).");
  if (r?.launch?.tx) p.links.push(links.tx(r.launch.tx, "Launch transaction"));
  if (r?.bundles?.[0]?.tx) p.links.push(links.tx(r.bundles[0].tx, "First bundle buy"));
  p.evidence = (r?.reasons || []).slice(0, 4).map((t) => ({ text: cap1(noDot(t)) }));
  if (!p.evidence.length && line?.detail) p.evidence = [{ text: noDot(line.detail) }];
  const why = noDot((r?.reasons || [])[0] || String(line?.detail || "").replace(/^(Rigged launch pattern|Needs a closer look):\s*/, ""));
  if (verdict === "red") return score(p, 0, `Red: a rigged launch pattern. ${cap1(why)}.`, { cap: { at: CAPS.ringRed, why: "Ring Radar flags a rigged launch" }, short: "Ring Radar flags a rigged launch pattern." });
  if (verdict === "amber") return score(p, 0.4, `Amber: the launch needs a closer look. ${cap1(why)}.`, { short: "Ring Radar says the launch needs a closer look." });
  return score(p, 1, "Clear: no snipe-tax exemptions beyond the dev, no bundle buys or reused bundlers in the first seconds.", { short: "Ring Radar found no rigged launch pattern." });
}

export function devsidePart(g, dl, A) {
  const p = part("devside", { links: [links.gate(A)] });
  const done = dl && ["pass", "warn", "fail"].includes(dl.status);
  if (!g?.checks?.length && !done) return notRead(p, "Not read: it is read with the Gate, which did not finish.");
  let line = (g?.checks || []).find((c) => c.key === "devlinks") || (done ? { key: "devlinks", status: "skip", detail: "" } : null);
  if (!line) return notApplicable(p, "Not measured for this token.");
  // the Gate's line is kept with its result for 10 minutes; a report finished since then (devlinks.mjs cache) is newer
  if (line.status === "skip" && done) line = { ...line, status: dl.status, detail: `${dl.label ? `${dl.label}. ` : ""}${String(dl.text || "").replace(/\.$/, "")}` };
  if (line.status === "skip") return notRead(p, `Not read: ${noDot(line.detail).replace(/^Not measured\s*/i, "not measured ").replace(/^./, (c) => c.toLowerCase())}.`);
  const sale = dl?.devSide?.lastSale;
  if (sale?.tx) p.links.push(links.tx(sale.tx, "Latest dev-side sale"));
  p.evidence = [{ text: noDot(line.detail) }];
  const said = (done && devsideSentence(dl)) || `${noDot(line.detail)}.`;
  if (line.status === "fail") return score(p, 0, `${dl?.label ? `${dl.label}. ` : ""}${said}`, { cap: { at: CAPS.devsideFail, why: "the dev side holds most of it or is selling" }, short: /selling now/i.test(line.detail) ? "The dev and wallets tied to it are selling now." : "The dev and wallets tied to it hold most of it." });
  // v4: a past dump by the dev side counts even when the wallets are empty now (status "pass"): scaled by what they got, nothing
  // under 1% of the supply (audit, 29 Nov 2026: SIGIL's linked wallets got 17.2% and sold 94% within seconds, yet it read 97)
  const got = Number(dl?.devSide?.gotPct) || 0, soldOfGot = Number(dl?.devSide?.soldOfGotPct) || 0;
  const penalties = [];
  if (got >= 1 && soldOfGot >= 50) {
    const pts = Math.round((soldOfGot >= 80 ? PENALTIES.devSold : PENALTIES.devSoldSome) * Math.min(1, got / 5));
    if (pts > 0) penalties.push({ pts, why: `the dev side got ${got.toFixed(1)}% of the supply and sold ${Math.round(soldOfGot)}% of it` });
  }
  if (line.status === "warn") return score(p, 0.4, said, { short: "The dev side wallets need a look.", ...(penalties.length ? { penalties } : {}) });
  if (penalties.length) return score(p, 0.7, said, { short: plainText(`the dev and the wallets tied to it sold ${Math.round(soldOfGot)}% of the coins they received (the dev wallet itself ${Math.round(Number(dl?.dev?.[0]?.soldPct) || 0)}%)`), penalties });
  return score(p, 1, said, { short: "The dev side wallets hold little and aren't selling." });
}

export function holdersPart(d, A) {
  const p = part("holders", { links: [links.holders(A), { label: "The Assay (JSON)", href: `/api/assay/${A}` }] });
  if (!d) return notRead(p, "Not read: The Assay did not answer in time.");
  if (d.status === "running") return notRead(p, "Not read yet: The Assay is still reading the coin's history. Check again in a minute.");
  if (d.status !== "done") return notRead(p, `Not read: The Assay could not read it${d.error ? ` (${noDot(String(d.error).slice(0, 100))})` : ""}.`);
  const flags = (d.flags || []).filter((f) => f.key !== "partial" && f.key !== "snipe");
  const red = flags.filter((f) => f.level === "red"), amber = flags.filter((f) => f.level === "amber");
  const partial = (d.flags || []).some((f) => f.key === "partial") || !!d.coverage?.partial;
  p.evidence = [...red, ...amber].slice(0, 5).map((f) => ({ status: f.level === "red" ? "fail" : "warn", label: f.title, text: noDot(f.detail) }));
  const facts = [d.holders?.top10Pct != null ? `top 10 wallets hold ${d.holders.top10Pct.toFixed(1)}%` : null, d.dev?.wallets?.length && d.dev.holdsPct != null ? `the dev holds ${d.dev.holdsPct.toFixed(1)}%` : null].filter(Boolean).join(", ");
  if (facts) p.evidence.push({ text: cap1(facts) });
  if (partial) p.evidence.push({ text: "Partial history: only the most recent transfers were read" });
  const v = 1 - 0.3 * red.length - 0.12 * amber.length;
  // explicit caps from The Assay's own numbers (27 Nov calibration: MOW 85 and PONS 88 read "No major flags" over a dump and
  // over wash trading). Every one that applies is listed; the lowest becomes the part's cap
  const caps = [];
  if (red.find((f) => f.key === "lp-pulled")) caps.push({ at: CAPS.lpPulled, why: "the dev pulled liquidity" });
  if (red.find((f) => f.key === "lp-unlocked")) caps.push({ at: CAPS.lpUnlocked, why: "the dev can still pull the pool's liquidity" });
  const devSold = Number(d.dev?.soldPct) || 0, sideSold = Number(d.devSide?.soldOfGotPct) || 0;
  const penalties = [];
  // the dev wallet's own selling here; the wallets linked to it are counted once, in the dev-side part (from devlinks itself)
  void sideSold;
  if (devSold >= 80) penalties.push({ pts: PENALTIES.devSold, why: `the dev wallet sold ${Math.round(devSold)}% of its coins` });
  else if (devSold >= 50) penalties.push({ pts: PENALTIES.devSoldSome, why: `the dev wallet sold ${Math.round(devSold)}% of its coins` });
  const wash = Number(d.wash?.washPct) || 0;
  if ((d.wash?.trades || 0) >= 50 && wash >= 70) penalties.push({ pts: PENALTIES.washVeryHigh, why: `${Math.round(wash)}% of all trades look like bots or wash trading` });
  else if ((d.wash?.trades || 0) >= 50 && wash >= 50) penalties.push({ pts: PENALTIES.washHigh, why: `${Math.round(wash)}% of all trades look like bots or wash trading` });
  // insiders with evidence (The Assay, v4): the dev, the wallets tied to it by funding or transfers, and the contracts it filled
  const ins = Number(d.holders?.insiderPct) || 0, coordP = Math.max(ins, Number(d.holders?.coordinatedPct) || 0);
  const whoHolds = coordP > ins + 1 ? "wallets tied to each other or to the dev" : "the dev and the wallets tied to it";
  if (coordP >= 50) caps.push({ at: CAPS.insidersMost, why: `${whoHolds} hold ${coordP.toFixed(1)}% of the supply` });
  else if (coordP >= 30) caps.push({ at: CAPS.insidersMany, why: `${whoHolds} hold ${coordP.toFixed(1)}% of the supply` });
  const top10e = Number(d.holders?.top10EffPct) || 0;
  if (top10e >= 60) penalties.push({ pts: PENALTIES.concentrated, why: `the 10 biggest holders hold ${top10e.toFixed(1)}% of the supply` });
  if (ins > 0) p.evidence.push({ text: `Insiders with evidence (the dev, wallets tied to it, contracts it filled) hold ${ins.toFixed(1)}%` });
  if (coordP > ins + 1) p.evidence.push({ text: `Wallets tied to each other (one funder, coins handed between them, contracts with no clear owner) hold ${coordP.toFixed(1)}%` });
  // who controls the liquidity (The Assay, 29 Nov 2026): positive evidence too
  if (d.liquidity?.burnedOrLocked && !d.liquidity?.devCanPull) p.evidence.push({ status: "pass", text: "The liquidity positions it created are burned (owned by 0x…dEaD), so nobody can pull them" });
  caps.sort((a, b) => a.at - b.at);
  // the flag that set the lowest cap leads, so the headline names the reason for the cap
  const leadWhy = caps[0]?.why || penalties.slice().sort((a, b) => b.pts - a.pts)[0]?.why || "";
  const lead = /wash/.test(leadWhy) ? red.find((f) => f.key === "wash") || amber.find((f) => f.key === "wash") : /hold \d/.test(leadWhy) && /dev/.test(leadWhy) ? red.find((f) => f.key === "insiders") || amber.find((f) => f.key === "insiders") : /dev/.test(leadWhy) && !/liquidity/.test(leadWhy) ? red.find((f) => f.key === "dev-sold") || amber.find((f) => f.key === "dev-sold") : null;
  const top = lead || red[0] || amber[0];
  if (!top) return score(p, 1, `No red or amber flags in what was measured${facts ? ` (${facts})` : ""}.`, { short: "The Assay found no red or amber flags in the holders." });
  const out = score(p, v, `${red.length ? `${red.length} red` : ""}${red.length && amber.length ? " and " : ""}${amber.length ? `${amber.length} amber` : ""} flag${red.length + amber.length > 1 ? "s" : ""}: ${noDot(top.detail)}.`,
    { short: `${noDot(top.detail)}.`, ...(caps.length ? { cap: caps[0], caps } : {}), ...(penalties.length ? { penalties } : {}) });
  // a structural red flag or a cap reads as red (and caps the verdict at 74); dev selling and wash trading are counted once, as
  // penalties, and read as a warning (v4)
  if (red.some((f) => !PENALIZED_FLAGS.has(f.key)) || caps.length) out.tone = "bad";
  else if (red.length) out.tone = "warn";
  return out;
}

const usd = (v) => (v == null || !isFinite(v) ? null : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${Number(v).toFixed(v < 10 ? 2 : 0)}`);
export function marketPart(tok, A, pulled = null) {
  const p = part("market", { links: [links.dex(A), links.explorer(A)] });
  // Check Watch saw 90%+ of a non-Pons pool's liquidity leave (from its high): capped until half of it is back
  if (pulled && pulled.from > 0) {
    const t = `Liquidity was pulled: ${usd(pulled.from)} → ${usd(pulled.to)} (${Math.round((1 - pulled.to / pulled.from) * 100)}% gone)`;
    p.evidence = [{ text: t }];
    return score(p, 0, `${t}.`, { cap: { at: CAPS.liqPulled, why: `liquidity was pulled (${usd(pulled.from)} → ${usd(pulled.to)})` }, short: `${t}.` });
  }
  if (!tok) return notRead(p, "Not read: no pool on the Robinhood Chain board or DexScreener answered.");
  const liq = tok.realLiquidityUsd ?? tok.liquidityUsd ?? null;
  const holders = tok.holders ?? null;
  if (liq == null && holders == null) return notRead(p, "Not read: neither liquidity nor a holder count is known yet.");
  const lv = liq == null ? null : liq >= 100_000 ? 1 : liq >= 25_000 ? 0.8 : liq >= 5_000 ? 0.55 : liq >= 1_000 ? 0.3 : 0.1;
  const hv = holders == null ? null : holders >= 1000 ? 1 : holders >= 250 ? 0.75 : holders >= 50 ? 0.5 : holders >= 10 ? 0.25 : 0.1;
  const v = lv != null && hv != null ? 0.6 * lv + 0.4 * hv : lv ?? hv;
  const bits = [liq != null ? `${usd(liq)} of liquidity${tok.realLiquidityUsd != null ? " (the money side of its pools)" : ""}` : null, holders != null ? `${holders.toLocaleString("en-US")} holders` : null, tok.mcapUsd ? `market cap ${usd(tok.mcapUsd)}` : null].filter(Boolean);
  p.evidence = bits.map((t) => ({ text: cap1(t) }));
  // v4: no floor for dead pools let ROCKSTAR ($2.94 of liquidity) read 62: under $1k there is little to sell into
  const deadCap = liq != null && liq < 100 ? { at: CAPS.liqDead, why: `only ${usd(liq)} of real liquidity is left` } : liq != null && liq < 1_000 ? { at: CAPS.liqTiny, why: `only ${usd(liq)} of real liquidity` }
    : liq != null && liq < 5_000 ? { at: CAPS.liqThin, why: `only ${usd(liq)} of real liquidity: a small sell moves the price hard` } : null;
  const thin = liq != null && liq < 5_000;
  const short = thin ? `Thin liquidity: ${usd(liq)}.` : holders != null && holders < 50 ? `Only ${holders} holders so far.`
    : liq != null ? `${usd(liq)} of liquidity${holders != null ? ` and ${holders.toLocaleString("en-US")} holders` : ""}.` : `${holders.toLocaleString("en-US")} holders.`;
  const out = score(p, v, `${cap1(bits.join(", "))}.`, { short, ...(deadCap ? { cap: deadCap } : {}) });
  if (deadCap && deadCap.at < CAPS.liqThin) out.tone = "bad";
  return out;
}

export function heelPart(h, A) {
  const p = part("heel", { links: [links.heel(A)] });
  if (!h) return notRead(p, "Not read: Heel did not finish in time.");
  if (h.kind && h.kind !== "coin") return notApplicable(p, "Heel did not read it as a coin.");
  const SEV = { none: 1, low: 0.8, medium: 0.55, high: 0.25, critical: 0 };
  if (h.partial && (h.severity || "none") === "none") return notRead(p, "Not read yet: Heel was still reading some sources.");
  const top = h.facts?.[0];
  if (top?.evidence?.url) p.links.push({ label: "Heel's evidence", href: top.evidence.url });
  p.evidence = (h.facts || []).slice(0, 3).map((f) => ({ text: noDot(f.text) }));
  const v = SEV[h.severity] ?? 1;
  const said = noDot(h.heel).replace(/^Heel:\s*/, "");
  // the headline keeps the finding's first clause ("Its $224M market cap is backed by only $15.5k of real money"), the
  // page keeps all of it
  const first = noDot(said.split(/:\s+(?=[A-Z])|;\s+|\s+\((?![^)]*%\))/)[0]).slice(0, 140);
  return score(p, v, `Weakest spot: ${said}.`, { short: v < 0.6 ? `${first.replace(/^./, (c) => c.toUpperCase())}.` : "Heel found no serious weak spot." });
}

export function clashPart(c, sym, A) {
  const p = part("clash");
  if (!c) return notRead(p, "Not read: other contracts on this ticker could not be listed.");
  if (!c.clash || !c.others?.length) return score(p, 1, c.count > 1 ? `The official contract for ${c.ticker}.` : `No other contract on Robinhood Chain uses the ticker ${c.ticker || sym}.`, { short: "No other contract uses its ticker." });
  const n = c.others.length;
  p.evidence = c.others.slice(0, 4).map((o) => ({ text: `${o.symbol || "?"} ${o.address}${o.bornAt ? `, born ${new Date(o.bornAt).toISOString().slice(0, 10)}` : ""}` }));
  if (c.oldest && lc(c.oldest) !== lc(A)) p.links.push({ label: "Check the oldest one", href: `/check/${getAddress(c.oldest)}` });
  if (c.thisOne === "oldest") return score(p, 0.8, `${n} other contract${n === 1 ? "" : "s"} use${n === 1 ? "s" : ""} the ticker ${c.ticker}. This one is the oldest.`, { short: `${n} other contract${n === 1 ? "" : "s"} share its ticker; this one is the oldest.` });
  return score(p, 0.2, `${n} other contract${n === 1 ? "" : "s"} use${n === 1 ? "s" : ""} the ticker ${c.ticker}, and this one is not the oldest. Check the address.`, { short: `${n} other contract${n === 1 ? "" : "s"} use its ticker, and this one isn't the oldest.` });
}

export function agePart(bornAt, src, A, now = Date.now()) {
  const p = part("age", { links: [links.explorer(A)] });
  if (!bornAt) return notRead(p, "Not read: the token's creation block could not be found.");
  const h = (now - bornAt) / 3600_000;
  const v = h < 1 ? 0.25 : h < 24 ? 0.55 : h < 168 ? 0.8 : 1;
  const age = h < 1 ? `${Math.max(1, Math.round(h * 60))} minutes` : h < 48 ? `${Math.round(h)} hours` : `${Math.floor(h / 24)} days`;
  return score(p, v, `${age} old: born ${new Date(bornAt).toISOString().slice(0, 16).replace("T", " ")} UTC${src === "pool" ? " (the date of its first pool)" : ", read from its creation block"}.`,
    { short: h < 24 ? `It is only ${age} old: too early to call it clean.` : `It is ${age} old.`, ...(h < 24 ? { cap: { at: CAPS.tooEarly, why: `it is only ${age} old: too early to call it clean` } } : {}) });
}

// Contract powers (27 Nov): what the token's owner can still do, from tokenHealth (robinhood.mjs: function selectors found in the
// deployed bytecode, owner(), the EIP-1967 proxy slot) plus the proxy's admin slot. Selectors are a heuristic, not an audit.
const ZERO_OR_DEAD = /^0x(0{40}|0{38}01|0{36}dead)$/i;
export function powersPart(h, A) {
  const p = part("powers", { links: [{ label: "Contract code", href: `${EXPLORER}/address/${A}?tab=contract` }, { label: "Token health (JSON)", href: `/api/token/health?address=${A}` }] });
  if (!h || h.error) return notRead(p, `Not read: the token's code could not be read just now${h?.error ? ` (${noDot(String(h.error).slice(0, 100))})` : ""}.`);
  if (h.isContract === false) return notApplicable(p, "There is no contract at this address.");
  const fn = h.functions || {};
  const has = (k) => (fn[k] || []).length > 0;
  const sigs = (k) => (fn[k] || []).slice(0, 2).join(", ");
  const ownerActive = !!h.owner && h.ownerRenounced === false;
  const upgradeable = !!h.proxy && /upgradeable/i.test(h.proxy.type || "");
  const adminLive = upgradeable && (h.proxyAdmin ? !ZERO_OR_DEAD.test(h.proxyAdmin) : ownerActive);
  if (h.kind === "pons" && !h.owner && !upgradeable) {
    p.findingKind = "info";
    return score(p, 1, "A Pons template coin: fixed supply, no owner() and no upgrade path, so nobody can mint, blacklist, pause or change its fees.", { short: "No owner powers: a Pons template coin." });
  }
  const live = [], caps = [];
  let v = 1;
  if (ownerActive && has("mint")) { v -= 0.6; live.push(`mint (${sigs("mint")})`); caps.push({ at: CAPS.powersMint, why: "an active owner can mint more of it" }); }
  if (ownerActive && has("blacklist")) { v -= 0.4; live.push(`blacklist (${sigs("blacklist")})`); }
  if (ownerActive && has("pause")) { v -= 0.3; live.push(`pause (${sigs("pause")})`); }
  if (ownerActive && has("trading")) { v -= 0.3; live.push(`trading switch (${sigs("trading")})`); }
  if (ownerActive && (has("blacklist") || has("pause") || has("trading"))) caps.push({ at: CAPS.powersTrap, why: "an active owner can blacklist wallets, pause transfers or switch trading off" });
  const penalties = [];
  if (ownerActive && has("fees")) { v -= 0.2; live.push(`fee setter (${sigs("fees")})`); penalties.push({ pts: PENALTIES.powersFees, why: "an active owner can change fees or taxes (no hard maximum read)" }); }
  if (ownerActive && has("limits")) { v -= 0.1; live.push(`limits (${sigs("limits")})`); }
  // powers in the code but no owner() to say who holds them (role-based control is not read here): said, lowered, never capped
  const orphan = ["mint", "blacklist", "pause", "trading", "fees"].filter((k) => !h.owner && has(k));
  if (orphan.length) { v -= 0.35; live.push(`${orphan.join(", ")} functions (${orphan.map(sigs).join(", ")}) with no owner() to show who can call them`); }
  if (adminLive) { v -= 0.4; live.push(`upgradeable proxy (implementation ${short(h.proxy.implementation)}${h.proxyAdmin && !ZERO_OR_DEAD.test(h.proxyAdmin) ? `, admin ${short(h.proxyAdmin)}` : ", upgraded by its owner"})`); caps.push({ at: CAPS.powersUpgrade, why: "it is an upgradeable proxy with a live admin: the code can be changed" }); }
  else if (upgradeable) { v -= 0.3; live.push(`upgradeable proxy (implementation ${short(h.proxy.implementation)}; who can upgrade it was not found)`); }
  p.evidence = [
    { text: h.owner ? `owner() = ${h.owner}${h.ownerRenounced ? " (renounced)" : ""}` : "No owner() function in the contract" },
    ...live.map((x) => ({ status: "fail", text: x })),
    ...(h.flags || []).filter((x) => x.level === "risk" || x.level === "warn").slice(0, 3).map((x) => ({ status: x.level === "risk" ? "fail" : "warn", text: noDot(x.text) })),
  ];
  if (!live.length) {
    const why = !h.owner ? "the contract has no owner()" : h.ownerRenounced ? `ownership is renounced (owner() = ${short(h.owner)})` : "no mint, blacklist, pause, trading, fee or limit functions were found";
    return score(p, 1, `No live owner powers: ${why}${upgradeable ? "" : ", and it is not an upgradeable proxy"}.`, { short: "No live owner powers in the contract." });
  }
  caps.sort((a, b) => a.at - b.at);
  const first = live[0].replace(/ \(.*$/, "");
  const out = score(p, v, `${ownerActive ? `An active owner (${short(h.owner)}) can still use` : "The contract keeps"} ${live.length === 1 ? "one power" : `${live.length} powers`}: ${live.join("; ")}.`,
    { short: caps[0]?.at === CAPS.powersMint ? "Its owner can still mint more of it." : caps[0]?.at === CAPS.powersTrap ? "Its owner can still block wallets or stop trading." : caps[0]?.at === CAPS.powersUpgrade ? "Its code can still be changed (upgradeable proxy)." : `Its owner keeps a ${first}.`,
      ...(caps.length ? { cap: caps[0], caps } : {}), ...(penalties.length ? { penalties } : {}) });
  if (caps.length) out.tone = "bad";
  return out;
}

// Phase 2: the claims a coin makes on its website and X account, each checked against the chain (checkclaims.mjs). cl =
// readClaims() + verified: [{ type, quote, url, status: proven | contradicted | unverified, evidence, link }].
const CLAIM_TYPE_NAMES = { lp: "Liquidity locked or burned", renounced: "Ownership renounced", tax: "Tax", supply: "Total supply", burn: "Supply burned", audit: "Audit", team: "Team", live: "Product live", listing: "Listing", partner: "Partnership" };
const KEY_CLAIMS = new Set(["lp", "renounced", "tax", "supply", "burn"]);
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };
const clipQ = (q, n = 70) => (String(q).length > n ? `${String(q).slice(0, n - 1).replace(/\s+\S*$/, "")}…` : String(q));
export function claimsPart(cl) {
  const p = part("claims");
  if (!cl) return notRead(p, "Not read: the website and X posts were not read in time.");
  const srcs = cl.sources || [];
  p.links = srcs.filter((x) => x.ok).map((x) => ({ label: x.kind === "website" ? "Website" : "X account", href: x.url }));
  if (!cl.website && !cl.x) return notApplicable(p, "No website or X account is known for this coin, so there were no claims to read.");
  const ok = srcs.filter((x) => x.ok);
  const where = ok.map((x) => (x.kind === "website" ? `its website (${hostOf(x.url)})` : "its X posts")).join(" and ");
  if (!ok.length) return notRead(p, `Not read: ${srcs.map((x) => `${x.kind === "website" ? `the website (${hostOf(x.url) || x.url})` : "X"}: ${x.why || "no answer"}`).join("; ")}.`);
  const v = (cl.verified || []).filter((c) => c && c.quote && c.url);
  if (!v.length) return notApplicable(p, `No checkable claim found on ${where}${cl.model ? "" : " (fixed patterns only: the AI reader gave no answer this time)"}.`);
  p.claims = v.map((c) => ({ type: c.type, name: CLAIM_TYPE_NAMES[c.type] || c.type, quote: c.quote, url: c.url, status: c.status, evidence: c.evidence, link: c.link || null }));
  p.evidence = v.map((c) => ({ status: c.status === "proven" ? "pass" : c.status === "contradicted" ? "fail" : "warn", label: `${CLAIM_TYPE_NAMES[c.type] || c.type}, ${c.status}`, text: `"${c.quote}" (${hostOf(c.url)}). ${noDot(c.evidence)}` }));
  const n = (st) => v.filter((c) => c.status === st).length;
  const pr = n("proven"), co = n("contradicted"), un = n("unverified");
  const val = (pr + 0.5 * un) / v.length;
  const bad = v.find((c) => c.status === "contradicted" && KEY_CLAIMS.has(c.type)) || null;
  const anyBad = bad || v.find((c) => c.status === "contradicted");
  const tally = `${v.length} claim${v.length === 1 ? "" : "s"} on ${where}: ${pr} proven, ${co} contradicted, ${un} unverified.`;
  const summary = anyBad ? `${tally} It says "${clipQ(anyBad.quote, 90)}", but ${noDot(anyBad.evidence).replace(/^./, (x) => x.toLowerCase())}.` : tally;
  const short = bad ? `It claims "${clipQ(bad.quote, 50)}", but the chain shows otherwise.` : anyBad ? `A claim on its site doesn't hold up: "${clipQ(anyBad.quote, 50)}".` : pr ? `${pr} of its ${v.length} claim${v.length === 1 ? "" : "s"} check out on chain.` : `Its ${v.length} claim${v.length === 1 ? "" : "s"} could not be checked.`;
  return score(p, val, summary, { short, ...(bad ? { cap: { at: CAPS.claimFalse, why: `the project claims "${clipQ(bad.quote, 60)}" and the chain contradicts it` } } : {}) });
}

/* ---------- the verdict in pieces (the coin page and the dashboard rows) ---------- */
// Two sub-scores from the parts already read: "Exit" (can you get out: the Gate and Ring Radar) and "Holders" (who holds and
// what they do: the dev side and The Assay), each the weighted share of its parts' values, with a word for where it sits.
const EXIT_WORDS = [[67, "clear"], [34, "risky"], [0, "blocked"]], HOLD_WORDS = [[67, "spread"], [34, "concentrated"], [0, "rigged"]];
const wordOf = (v, words) => (v == null ? null : words.find(([m]) => v >= m)[1]);
export function subScores(parts) {
  const pick = (keys) => parts.filter((p) => keys.includes(p.key) && p.status === "scored" && p.weight > 0);
  const avg = (keys) => { const ps = pick(keys); if (!ps.length) return null; const w = ps.reduce((t, p) => t + p.weight, 0); return Math.round((100 * ps.reduce((t, p) => t + p.weight * p.value, 0)) / w); };
  const line = (keys) => { const ps = pick(keys).sort((a, b) => a.value - b.value); return ps[0] ? ps[0].short || ps[0].summary : null; };
  const exit = avg(["gate", "ring", "powers"]), holders = avg(["devside", "holders"]);
  return { exit, exitWord: wordOf(exit, EXIT_WORDS), exitLine: line(["gate", "ring", "powers"]), holders, holdersWord: wordOf(holders, HOLD_WORDS), holdersLine: line(["devside", "holders"]) };
}
/** Findings as a reader scans them: RISK, MISSING, WORKS, INFO, from the parts and the claims, each with its evidence links. */
export function findingsOf(parts) {
  const out = [];
  for (const p of parts) {
    if (p.key === "claims" && p.claims?.length) {
      for (const c of p.claims) out.push({ kind: c.status === "proven" ? "works" : c.status === "contradicted" ? "risk" : "missing", title: `Claim: ${c.name}`, text: `"${c.quote}". ${noDot(c.evidence)}.`, links: [c.link, { label: "Where it was found", href: c.url }].filter((l) => l && l.href) });
      continue;
    }
    const kind = p.findingKind || (p.status === "scored" ? (p.tone === "good" ? "works" : "risk") : p.status === "not read" ? "missing" : "info");
    out.push({ kind, title: p.name, text: p.summary, links: (p.links || []).slice(0, 3) });
  }
  const order = { risk: 0, missing: 1, works: 2, info: 3 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}
/** What would move the verdict, from what was read: at most three short phrases. */
export function whatWouldChange(parts) {
  const P = (k) => parts.find((p) => p.key === k) || {};
  const out = [];
  const g = P("gate");
  if (g.noSellRoute) out.push("a route to sell it back opening, on Troya or through KyberSwap");
  else if (g.notSellable) out.push("the test sell going through");
  else if (g.cap && /fees and taxes/i.test(g.summary || "")) out.push("fees and taxes coming down");
  else if (g.cap && /no route to buy/i.test(g.summary || "")) out.push("a route to buy it appearing");
  else if (g.status === "scored" && g.value === 0.5) out.push("the first buyers arriving, so a sell back can be tested");
  const d = P("devside"), h = P("holders");
  if ((d.status === "scored" && d.value < 1) || (h.status === "scored" && /dev/i.test(h.summary || "") && h.tone !== "good")) out.push("the wallets linked to the dev selling what they still hold");
  if (h.status === "scored" && /round-trip|wash/i.test(h.summary || "")) out.push("real trading replacing the round-trip trades");
  else if (h.status === "scored" && /biggest wallets/i.test(h.summary || "") && h.tone !== "good") out.push("the biggest wallets spreading out");
  const unread = parts.filter((p) => CORE_PARTS.includes(p.key) && p.status === "not read").map((p) => p.name);
  if (unread.length) out.push(`${unread.join(", ")} being read`);
  const m = P("market");
  if (m.status === "scored" && m.value < 0.6) out.push("more liquidity and more holders");
  const a = P("age");
  if (a.status === "scored" && a.value < 0.8) out.push("time: it is still young");
  const pw = P("powers");
  if (pw.status === "scored" && pw.value < 1) out.unshift("the owner renouncing the powers it still holds");
  const c = P("claims");
  if (c.cap) out.push("the project correcting its claim, or the chain catching up with it");
  if (!out.length) out.push("a failed Gate check, the dev side starting to sell, or a rigged-launch finding");
  return out.slice(0, 3);
}
/** The coin's facts for the page (all read at check time; null where not read). */
function coinFacts(f) {
  const t = f.token || {};
  const dev = f.devlinks?.dev?.[0]?.wallet || f.assay?.dev?.wallets?.[0] || null;
  // the links the token contract keeps (a Pons token's socials(), read by the claims reader) when the listing has none
  const oc = f.claims?.onchain || {};
  return { launchpad: t.launchpad || null, website: t.website || oc.website || null, x: t.twitter || oc.twitter || null, telegram: t.telegram || oc.telegram || null, mcapUsd: t.mcapUsd ?? null, priceUsd: t.priceUsd ?? null,
    change1h: t.change1h ?? null, change24h: t.change24h ?? null, volume24hUsd: t.volume24hUsd ?? null, liquidityUsd: t.realLiquidityUsd ?? t.liquidityUsd ?? null, holders: t.holders ?? null,
    bornAt: f.bornAt || t.bornAt || null, dev: dev ? String(dev) : null };
}

/**
 * The score from the facts read at check time (pure: no network). f = { address, kind, symbol, name, gate, ring, devlinks,
 * assay, token, heel, clash, bornAt, bornSrc, now }. kind "stock" | "major" | "unknown" are named, never scored.
 */
export function scoreCheck(f) {
  const A = f.address;
  const base = { address: A, kind: f.kind || "coin", symbol: cleanSym(f.symbol) || null, name: String(f.name || "").slice(0, 60) || null, checkedAt: f.now || Date.now() };
  if (f.kind === "unknown") {
    return { ...base, score: null, label: "Not a token on Robinhood Chain", tone: "grey", headline: f.why || "There is no token at this address on Robinhood Chain.", reasons: [{ tone: "grey", text: f.why || "There is no token at this address on Robinhood Chain.", link: { label: "Blockscout", href: `${EXPLORER}/address/${A}` } }], parts: [], caps: [], gatePassed: false, partial: false };
  }
  const gate = gatePart(f.gate, A);
  if (f.kind === "stock" || f.kind === "major") {
    const what = f.kind === "stock" ? "a tokenized stock on Robinhood Chain" : "a major token on Robinhood Chain";
    const m = marketPart(f.token, A);
    const price = f.token?.priceUsd != null ? `Price ${f.token.priceUsd >= 1 ? `$${f.token.priceUsd.toFixed(2)}` : `$${Number(f.token.priceUsd).toPrecision(4)}`}${f.token.change24h != null ? ` (${f.token.change24h > 0 ? "+" : ""}${Number(f.token.change24h).toFixed(2)}% in 24 h)` : ""}.` : null;
    for (const p of [gate, m]) { p.weight = 0; }
    const reasons = [
      { tone: "grey", text: `${cap1(what)}, not a launch: it is not scored like a meme coin.`, link: links.token(A) },
      price ? { tone: "grey", text: price, link: links.dex(A) } : null,
      gate.status === "scored" ? { tone: gate.tone, text: `Troya Gate: ${gate.summary}`, link: links.gate(A) } : null,
    ].filter(Boolean).slice(0, 3);
    return { ...base, score: null, label: f.kind === "stock" ? "Tokenized stock" : "Major token", tone: "grey", headline: `${cap1(what)}, not a launch, so it gets no meme-coin score.`, reasons, parts: [gate, m], caps: [], gatePassed: gate.status === "scored" && gate.value >= 0.75 && !gate.cap, partial: gate.status === "not read", coin: coinFacts(f), priceUsd: Number(f.token?.priceUsd) > 0 ? Number(f.token.priceUsd) : null };
  }
  const parts = [gate, ringPart(f.gate, f.ring, A), devsidePart(f.gate, f.devlinks, A), holdersPart(f.assay, A), marketPart(f.token, A, f.pulled || null), heelPart(f.heel, A), clashPart(f.clash, base.symbol, A), agePart(f.bornAt, f.bornSrc, A, base.checkedAt), claimsPart(f.claims), powersPart(f.health, A)];
  for (const p of parts) { p.summary = plainText(p.summary); if (p.short) p.short = plainText(p.short); for (const e of p.evidence || []) if (e.text) e.text = plainText(e.text); }
  const read = parts.filter((p) => p.status === "scored" && p.weight > 0);
  const W = read.reduce((s, p) => s + p.weight, 0);
  const caps = parts.filter((p) => p.status === "scored" && (p.cap || p.caps)).flatMap((p) => (p.caps || [p.cap]).map((c) => ({ part: p.key, at: c.at, why: c.why })));
  if (gate.status !== "scored") caps.push({ part: "gate", at: CAPS.gateNotRead, why: "the Gate could not run, so nothing shows it can be sold back" });
  const unread = parts.filter((p) => CORE_PARTS.includes(p.key) && p.status === "not read");
  if (unread.length) caps.push({ part: unread[0].key, at: CAPS.unread, why: `${unread.map((p) => p.name).join(", ")} ${unread.length === 1 ? "was" : "were"} not read yet` });
  for (const p of read) p.points = +(p.weight * p.value).toFixed(1);
  // the three reasons: what set a cap first, then what cost the most points, then (if fewer than three) the strongest parts
  const bad = read.filter((p) => p.value < 1 || p.tone !== "good").map((p) => ({ p, k: (p.cap ? 1000 - p.cap.at : 0) + (p.tone === "bad" ? 100 : 0) + p.weight * (1 - p.value) })).sort((a, b) => b.k - a.k).map((x) => x.p);
  const good = read.filter((p) => p.value >= 0.8 && !bad.includes(p)).sort((a, b) => b.weight - a.weight);
  // two parts can tell the same fact (the dev side and The Assay both report dev-linked selling): show it once
  const seenShort = new Set();
  const pick = [...bad.filter((p) => p.weight * (1 - p.value) >= 1.5 || p.cap || p.tone === "bad"), ...good, ...bad].filter((p, i, a) => a.indexOf(p) === i)
    .filter((p) => { const k = String(p.short || p.summary || "").trim().toLowerCase(); if (!k || seenShort.has(k)) return false; seenShort.add(k); return true; }).slice(0, 3);
  const reasons = pick.map((p) => ({ part: p.key, tone: p.tone, text: `${p.name}: ${p.summary}`, short: p.short || p.summary, link: p.links[0] || null }));
  if (gate.status !== "scored" && reasons.length < 3) reasons.push({ part: "gate", tone: "grey", text: `${gate.name}: ${gate.summary}`, short: "The Gate could not run, so a sell back is not proven.", link: gate.links[0] });
  // v4: "No major flags" is out of reach only for a red flag in a part that decides safety (FLAG_PARTS); a warning costs points
  const badPart = read.find((p) => p.tone === "bad" && FLAG_PARTS.has(p.key) && !p.cap);
  if (badPart) caps.push({ part: badPart.key, at: CAPS.flagged, why: `${badPart.name} raised a red flag` });
  caps.sort((a, b) => a.at - b.at);
  const penalties = read.flatMap((p) => (p.penalties || []).map((x) => ({ part: p.key, pts: x.pts, why: x.why })));
  const penaltyPts = penalties.reduce((t, x) => t + x.pts, 0);
  let s = W ? Math.round((100 * read.reduce((t, p) => t + p.weight * p.value, 0)) / W) : null;
  const raw = s;   // the weighted sum before penalties and caps (holder review, 27 Nov 2026: show what is behind the number)
  if (s != null) s = Math.max(0, s - penaltyPts);
  // a cap sets the ceiling; under it a coin keeps its place by its own evidence instead of sitting on the cap (v4)
  // (monotonic: every capped coin is scaled by the same factor, so more evidence never ranks lower)
  if (s != null && caps.length) s = Math.round((caps[0].at * s) / 100);
  // a real penalty (a dev dump, wash trading, an active fee setter: 10 points or more) keeps the coin out of "No major flags"
  // (v4.1, 29 Nov 2026: with those caps turned into penalties, MOW's 97% dev sale and PONS's 72% wash trades read "No major flags")
  if (s != null && penaltyPts >= 10 && s > CAPS.flagged) s = CAPS.flagged;
  const enough = W >= MIN_READ_WEIGHT || (gate.status === "scored" && W >= MIN_READ_WITH_GATE);
  if (!enough) s = null;
  let band = bandOf(s);
  // thin liquidity or a coin under a day old holds the number down for want of evidence, not for a finding: said as such
  // ("Thin liquidity" / "Too early") instead of "Risky", the way larpcheck says neutral or too early (v4)
  const lead = caps[0];
  if (band && s != null && s >= 25 && s < 75 && lead && ((lead.part === "market" && lead.at === CAPS.liqThin) || (lead.part === "age" && lead.at === CAPS.tooEarly)) && !read.some((p) => p.tone === "bad" && FLAG_PARTS.has(p.key)))
    band = { min: band.min, label: lead.part === "age" ? "Too early" : "Thin liquidity", tone: "warn" };
  const partial = parts.some((p) => p.status === "not read" && /still|did not finish|in time/i.test(p.summary));
  return {
    ...base, score: s, label: enough ? band.label : "Not enough read", tone: enough ? band.tone : "grey",
    headline: enough ? (reasons[0]?.short || reasons[0]?.text || "") : "Too few checks could be read just now. Try again in a minute.",
    reasons, parts, caps, readWeight: W, partial,
    // the line under the score: raw sum, the cap that lowered it (if one did), how many parts were read, the method version
    basis: { raw, penalties, penaltyPts, cap: raw != null && caps.length && caps[0].at < raw ? { at: caps[0].at, why: caps[0].why, part: caps[0].part } : null,
      read: read.length, of: parts.filter((p) => p.weight > 0).length, method: METHOD.version, methodNote: METHOD.note,
      // how much of the evidence was read: weight read out of the weight that applies to this coin (n/a parts left out)
      coverage: (() => { const applies = parts.filter((p) => p.weight > 0 && p.status !== "n/a").reduce((t, p) => t + p.weight, 0); return applies ? { read: W, of: applies, pct: Math.round((100 * W) / applies) } : null; })(),
      confidence: (() => { const applies = parts.filter((p) => p.weight > 0 && p.status !== "n/a").reduce((t, p) => t + p.weight, 0); const c = applies ? W / applies : 0; return unread.length ? "low" : c >= 0.9 ? "high" : c >= 0.7 ? "medium" : "low"; })() },
    sub: subScores(parts), findings: findingsOf(parts), changes: whatWouldChange(parts), coin: coinFacts(f),
    priceUsd: Number(f.token?.priceUsd) > 0 ? Number(f.token.priceUsd) : null, notSellable: !!gate.notSellable,
    // Buy only after a passed Gate, and never while Ring Radar is red or the dev side fails (the Gate's own result is kept
    // 10 minutes, so a ring or dev-side read that finished after it still counts here; Swap runs the Gate again anyway)
    gatePassed: gate.status === "scored" && !gate.cap && !gate.noSellRoute && (f.gate?.word === "passed" || f.gate?.word === "notes")
      && !parts.some((p) => (p.key === "ring" || p.key === "devside") && p.status === "scored" && p.value === 0)
      // and never over liquidity that was pulled or that the dev can still pull (29 Nov 2026: MOW showed Buy after a 94% pull)
      && !caps.some((c) => (c.part === "market" && /pulled/i.test(c.why || "")) || /pulled liquidity|pull the pool/i.test(c.why || "")),
  };
}

/* ---------- reading the facts (the modules above, through their caches) ---------- */
async function gather(A, waitMs = WAIT_MS, hints = []) {
  const R = await import("./robinhood.mjs");
  const code = await R.rpc("robinhood", "eth_getCode", [A, "latest"], { timeoutMs: 12_000 }).catch((e) => { throw Object.assign(new HttpError(502, `Robinhood Chain could not be read just now (${e.message}). Try again in a minute.`), { expose: true }); });
  const now = Date.now();
  if (!code || code === "0x" || /^0xef0100/i.test(code)) return { address: A, kind: "unknown", why: code && /^0xef0100/i.test(code) ? "This is a wallet (an EIP-7702 account), not a token on Robinhood Chain." : "There is no contract at this address on Robinhood Chain, so it is not a token here.", now };
  const meta = await R.tokenMeta(A).catch(() => null);
  if (!meta || meta.symbol == null) return { address: A, kind: "unknown", why: "This contract is not a token Troya can read on Robinhood Chain (no ERC-20 name, symbol and supply).", now };
  const [M, S] = await Promise.all([import("./market.mjs"), import("./sentry.mjs").catch(() => null)]);
  const major = M.majorOf?.(A);
  const stock = !major && (M.isStock(A) || !!S?.isStock?.(A));
  const deadline = Date.now() + waitMs;
  const left = () => Math.max(500, deadline - Date.now());
  const tokP = within(M.getRobinhoodToken(A).then((r) => r?.token || null), left());   // no shorter cap: a cold coin took ~14 s here
  // the Gate, and once more when its route or pool reading failed: one failed quote must not flip a verdict (HOOKR read 60,
  // then "no route" minutes later). The second answer is the one used; an error or a timeout is "not read", never a fail
  const gateP = within(import("./badge.mjs").then(async (B) => {
    const g = await B.badgeResult(A).catch((e) => ({ verdict: "error", error: String(e?.message || e).slice(0, 160) }));
    const shaky = (g?.checks || []).some((c) => c.status === "fail" && ["route", "depth", "impact", "sim"].includes(c.key));
    if (!shaky || !B.badgeFresh) return g;
    const again = await within(B.badgeFresh(A).then((x) => ({ ...x, retried: true })), Math.max(1000, deadline - Date.now() - 1000), null);
    return again && (again.checks || []).length ? again : g;
  }), left());
  if (major || stock) {
    const [token, gate] = await Promise.all([tokP, gateP]);
    return { address: A, kind: major ? "major" : "stock", symbol: major?.symbol || token?.symbol || meta.symbol, name: major?.name || token?.name || meta.name, gate, token, now };
  }
  // Ring Radar: cache first; when it is empty a real read starts now, beside the rest (ringCheck joins the read the Gate
  // began) and is waited for within the budget, like Telegram's /gate; a slow read goes on and fills the cache for next time
  const ringP = within(import("./ringradar.mjs").then((m) => m.ringCached?.(A) || m.ringCheck(A)), left());
  const assayP = within(import("./assay.mjs").then((m) => m.assay(A, { deep: true, waitMs: left() })), left() + 500);
  // phase 2: the website and X claims, read beside the rest; checked once the Gate and The Assay are in (or out of time)
  const claimsP = within(tokP.then(async (tok) => {
    const CC = await import("./checkclaims.mjs");
    const cl = await CC.readClaims(A, { token: tok, hints });
    if (!cl.claims.length) return { ...cl, verified: [] };
    const [cf, g, as] = await Promise.all([CC.chainFacts(A), gateP, assayP]);
    return { ...cl, verified: await CC.verifyClaims(cl.claims, { address: A, gate: g, assay: as, ...cf, siteLinks: cl.siteLinks }) };
  }), left() + 1500);
  // contract powers: tokenHealth (bytecode selectors, owner(), the proxy slot) and, for a proxy, its EIP-1967 admin slot
  const healthP = within(R.tokenHealth(A).then(async (h) => {
    if (h?.proxy && /upgradeable/i.test(h.proxy.type || "")) {
      const slot = await R.rpc("robinhood", "eth_getStorageAt", [A, "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103", "latest"]).catch(() => null);
      if (slot && /^0x[0-9a-f]+$/i.test(slot)) h = { ...h, proxyAdmin: "0x" + slot.slice(-40) };
    }
    return h;
  }).catch((e) => ({ error: String(e?.message || e).slice(0, 120) })), Math.min(left(), 15_000));
  const [token, gate, assay, heel, clash, bornAt, claims, health] = await Promise.all([
    tokP, gateP, assayP,
    within(import("./heel.mjs").then((m) => m.heel(A)), left()),
    within(M.nameClash(A), Math.min(left(), 8000)),
    within(import("./tokenage.mjs").then((m) => m.bornAt(A, { waitMs: Math.min(left(), 6000) })), Math.min(left(), 6500)),
    claimsP, healthP,
  ]);
  // Ring Radar and the dev side were read by the Gate itself: these are cache hits, never a second read
  // (a "still reading" line means the first read is under way: the cache is asked, never a second read)
  const RR = await import("./ringradar.mjs").catch(() => null);
  const ring = RR?.ringCached?.(A) || (await ringP);
  const devlinks = await import("./devlinks.mjs").then((m) => m.devLinksCached(A)).catch(() => null);
  const bornSrc = await import("./tokenage.mjs").then((m) => m.bornSource(A)).catch(() => null);
  const pulled = await import("./checkwatch.mjs").then((m) => m.pulledOf(A)).catch(() => null);
  return { address: A, kind: "coin", symbol: token?.symbol || gate?.symbol || meta.symbol, name: token?.name || gate?.name || meta.name, gate, ring, devlinks, assay, token, heel, clash, claims, health, pulled, bornAt: bornAt || token?.bornAt || null, bornSrc, now };
}

/* ---------- the cache, the queue and the record ---------- */
const memo = new Map();                       // address → { at, ttl, res } | { p }
let running = 0;
const waiters = [];
async function slot(fn) {
  if (running >= MAX_RUNNING) await new Promise((r) => waiters.push(r));
  running++;
  try { return await fn(); } finally { running--; waiters.shift()?.(); }
}
const cached = (A) => { const h = memo.get(lc(A)); return h?.res && Date.now() - h.at < h.ttl ? h.res : null; };

/** The check for one coin (cached 10 minutes; 1 minute while a part is still reading). via: x | telegram | web | api. */
// X and Telegram wait longer than a web page: a reply should carry as many parts as can be read
const WAIT_CHAT_MS = Math.max(WAIT_MS, Number(process.env.CHECK_WAIT_CHAT_MS) || 40_000);
// accuracy first (owner, 29 Nov 2026): X waits up to 4 minutes for every core part, the web page up to 3
const X_BUDGET_MS = Math.max(WAIT_CHAT_MS, Number(process.env.CHECK_X_BUDGET_MS) || 240_000);
export async function troyaCheck(address, { via = "web", by = null, record = true, waitMs = via === "x" || via === "telegram" ? WAIT_CHAT_MS : WAIT_MS, fresh: again = false, hints = [] } = {}) {
  if (!isAddress(String(address || ""))) throw new HttpError(400, "Paste a token address on Robinhood Chain (0x + 40 hex characters).");
  const A = getAddress(String(address).toLowerCase());
  const k = lc(A);
  if (STORY_VIAS.has(via)) kickStory(A, (hints || []).slice(0, 6));
  // again: read once more past a cached partial answer (the parts that finished since are cache hits in their own modules)
  let res = again && (cached(A)?.partial || !settled(cached(A))) ? null : cached(A), fresh = false;
  if (!res) {
    let h = memo.get(k);
    if (!h?.p) {
      h = { p: slot(() => gather(A, waitMs, (hints || []).slice(0, 6))).then((f) => scoreCheck(f)) };
      memo.set(k, h);
      h.p.then((r) => { memo.set(k, { at: Date.now(), ttl: r.partial ? TTL_PARTIAL : TTL, res: r }); if (memo.size > 3000) memo.delete(memo.keys().next().value); }, () => { if (memo.get(k) === h) memo.delete(k); });
      fresh = true;
    }
    res = await h.p;
  }
  // every check asked from X or Telegram is kept; from the web, once per fresh computation (a reload is not a new check)
  // a coin whose liquidity was pulled is kept even when the re-read is incomplete (CINU 0x3c6f still showed 74 after its pull)
  const pulledNow = (res?.caps || []).some((c) => c.part === "market" && /pulled/i.test(c.why || ""));
  if (record && store && (complete(res) || (pulledNow && res.score != null)) && (fresh || via === "x" || via === "telegram")) await saveRow(res, via, by).catch((e) => console.warn("[check] save", e.message));
  return { ...res, story: await storyFor(A, res).catch(() => null), cached: !fresh };
}

/* ---------- the Story score (story.mjs, 29 Nov 2026): is the project what it says it is ----------
 * Read beside the coin parts, for checks a person asked for (X, Telegram, the web, the API, MCP), never for Check Watch's own
 * re-reads. Cached 6 hours per coin; while it is being read the answer carries { status: "reading" }. */
const STORY_VIAS = new Set(["x", "telegram", "web", "api", "mcp"]);
const STORY_ON = process.env.STORY_OFF !== "1";
const kicking = new Set();
function kickStory(A, hints = []) {
  const k = lc(A);
  if (!STORY_ON || kicking.has(k)) return;
  kicking.add(k);
  (async () => {
    const S = await import("./story.mjs");
    if (S.storyCached(A) || S.storyReading(A)) return;
    const [R, M, CC] = await Promise.all([import("./robinhood.mjs"), import("./market.mjs"), import("./checkclaims.mjs")]);
    const [meta, tok] = await Promise.all([R.tokenMeta(A).catch(() => null), M.getRobinhoodToken(A).then((x) => x?.token || x).catch(() => null)]);
    if (!meta?.symbol || M.majorOf?.(A) || M.isStock?.(A)) return;
    const cl = await CC.readClaims(A, { token: tok, hints });
    const born = Number(tok?.bornAt) || null;
    await S.readStory(A, { coin: { name: tok?.name || meta.name, symbol: tok?.symbol || meta.symbol, launchpad: tok?.launchpad || tok?.dex || null, ageDays: born ? Math.round((Date.now() - born) / 864e5) : null }, claims: cl });
  })().catch((e) => console.warn("[story]", e.message)).finally(() => kicking.delete(k));
}
const storyBusy = async (A) => kicking.has(lc(A)) || (await import("./story.mjs").then((S) => S.storyReading(A)).catch(() => false));
/** The latest Story per coin for the lists (stories.json, kept by story.mjs) → { word, score } or null. */
async function storyMap() { try { return store ? await store.readJson("stories.json", {}) : {}; } catch { return {}; } }
const storyBrief = (r, sm) => { const s = r.story || sm?.[lc(r.address)]; return s?.word && s.score != null ? { word: s.word, score: s.score } : null; };
/** The Story for one answer: the cached read with the coin side's rules over it, "reading", or null. */
export async function storyFor(A, res) {
  if (!STORY_ON || !res || res.kind !== "coin") return null;
  const S = await import("./story.mjs").catch(() => null);
  const s = S?.storyCached(A) || (await S?.storyFromDisk?.(A).catch(() => null));
  if (!s) return (await storyBusy(A)) ? { status: "reading", note: "Troya is reading the website and the X account and trying the product. The Story score follows in a minute or two." } : null;
  const claimsPart = (res.parts || []).find((p) => p.key === "claims") || null;
  // rug mechanics on the coin side make the story a SCAM: a test sell that failed, or a transfer tax that takes half a sale or
  // more. Not the Gate's round-trip "fees and taxes" (on a thin pool it includes the price impact: GMEC read 87% with a working
  // sell) and not "no route sells it back" (a routing gap, not a honeypot: OLT)
  const pctIn = (t) => Math.max(0, ...(String(t || "").match(/\d+(?:\.\d+)?(?=%)/g) || []).map(Number));
  const gateEv = ((res.parts || []).find((p) => p.key === "gate")?.evidence || []);
  const taxLine = gateEv.find((e) => /transfer tax/i.test(e.label || ""));
  const taxTrap = taxLine && pctIn(taxLine.text) >= 50 ? `about ${pctIn(taxLine.text).toFixed(0)}% of every transfer is taken as tax` : null;
  const sellFail = !!res.notSellable || (res.caps || []).some((c) => c.part === "gate" && /test sell failed|could not be sold|sell.*(fails|failed|reverts)/i.test(c.why || "") && !/not read|no route/i.test(c.why || ""));
  const unsellable = sellFail ? true : taxTrap || false;
  const pulled = (res.caps || []).some((c) => c.part === "market" && /pulled/i.test(c.why || ""));
  return S.storyWithCoin(s, { claimsPart, unsellable, pulled, coinScore: res.score ?? null });
}

/* ---------- the web: a cold coin is "reading", never "not enough read" on a first visit ---------- */
// A result people may see as the answer: a scored coin, or a stock, a major or an unknown address (those have no score).
// Complete (27 Nov, second calibration): a coin's answer is shown only once the Gate and every core part that applies (Ring
// Radar on a Pons coin, the dev side, the holders) has been read. Provisional scores jumped once the rest came in (DCTY and
// Rockstar 52 → 35, MOW 74 → 85, CASHCAT 74 → 90). Stocks, majors and unknown addresses have no parts to wait for.
/** drop the cached answer for a coin so the next check reads it from scratch (Check Watch, after an on-chain change) */
export const forget = (address) => { memo.delete(lc(address)); };
export const complete = (r) => !!r && (r.kind !== "coin" || (r.score != null && !(r.parts || []).some((p) => CORE_PARTS.includes(p.key) && p.status === "not read")));
// what may stand once the time is up: the Gate was read and there is a score (shown with its "not read yet" cap)
export const usable = (r) => !!r && (r.kind !== "coin" || (r.score != null && (r.parts || []).some((p) => p.key === "gate" && p.status === "scored")));
export const settled = complete;
const WEB_BUDGET_MS = Math.max(20_000, Number(process.env.CHECK_WEB_BUDGET_MS) || 180_000);
const runs = new Map();                       // address → { at, p, done, res }: one background read per coin, the polls join it
/** The web's read of a coin: the cached answer when it is settled, else one background run (checkForChat's re-reads, up to
 *  WEB_BUDGET_MS) that keeps going after the request that started it. Returns the run. */
export function webRun(A) {
  const k = lc(A);
  const hit = cached(A);
  if (settled(hit)) return { done: true, res: { ...hit, cached: true }, p: Promise.resolve({ ...hit, cached: true }) };
  const old = runs.get(k);
  if (old && (!old.done || Date.now() - old.at < TTL_PARTIAL)) return old;
  const run = { at: Date.now(), done: false, res: null };
  // the first read gets the web's usual wait; the re-reads fill in what was still reading. Each answer is kept as it comes,
  // so the page can show the first score while the rest goes on
  run.p = checkForChat(A, { via: "web", budgetMs: WEB_BUDGET_MS, firstWaitMs: WAIT_MS, onResult: (r) => { run.res = r; } }).then((r) => { run.res = r; return r; }, (e) => { run.error = e; throw e; }).finally(() => { run.done = true; run.at = Date.now(); });
  run.p.catch(() => {});
  runs.set(k, run);
  if (runs.size > 500) for (const [key, v] of runs) if (v.done && Date.now() - v.at > TTL) runs.delete(key);
  return run;
}
/** GET /api/check/:address: the answer when there is one; otherwise { pending: true } while the reads go on (check.js polls).
 *  After the whole budget without a score the honest answer is returned with final: true; the page still says "reading". */
export async function webAnswer(address, waitMs = 8000) {
  if (!isAddress(String(address || ""))) throw new HttpError(400, "Paste a token address on Robinhood Chain (0x + 40 hex characters).");
  const A = getAddress(String(address).toLowerCase());
  kickStory(A);
  const run = webRun(A);
  const t0 = Date.now();
  while (!run.done && !settled(run.res) && Date.now() - t0 < waitMs) await sleep(250);
  // the cached coin answer carries no Story (it is read on its own clock): the latest one is attached on every answer
  const r = run.res && run.res.kind === "coin" ? { ...run.res, story: await storyFor(A, run.res).catch(() => null) } : run.res;
  if (run.error && !r) throw run.error;
  if (settled(r)) return publicResult(await enrich(r));
  // the budget is spent: the answer stands only when the Gate was read; otherwise the page keeps saying "still reading"
  if (run.done && usable(r)) return { ...publicResult(await enrich(r)), final: true };
  if (run.done) return { address: A, pending: false, stillReading: true, note: "Troya could not finish reading this coin within a minute (the Gate or other checks are slow right now). The reads go on; check again in a minute." };
  return { address: A, pending: true, startedAt: run.at, budgetSeconds: WEB_BUDGET_MS / 1000, note: "Troya is still reading this coin: the Gate's simulated buy and test sell, Ring Radar, the dev side, The Assay and Heel. Ask again in a few seconds." };
}

/**
 * X and Telegram (phase 2, cold start): one check within CHECK_WAIT_CHAT_MS, read again while parts are still reading and time
 * is left, so a slow coin is answered with a score instead of "not enough read". Recorded once, at the end.
 */
export async function checkForChat(address, { via = "telegram", by = null, hints = [], budgetMs = WAIT_CHAT_MS, firstWaitMs = budgetMs, pauseMs = 3000, onResult = null } = {}) {
  const end = Date.now() + budgetMs;
  let r = await troyaCheck(address, { via, by, hints, record: false, waitMs: Math.min(firstWaitMs, budgetMs) });
  onResult?.(r);
  for (let i = 0; i < 8 && !complete(r) && end - Date.now() > pauseMs + 4000; i++) {
    await sleep(pauseMs);
    r = await troyaCheck(address, { via, by, hints, record: false, fresh: true, waitMs: Math.max(3000, Math.min(end - Date.now() - 500, firstWaitMs)) });
    onResult?.(r);
  }
  // the Story is read beside the coin parts: wait for it inside the same budget once the coin side is complete
  if (complete(r) && r.story?.status === "reading") {
    for (let i = 0; i < 60 && end - Date.now() > 2500 && r.story?.status === "reading"; i++) { await sleep(2000); r = { ...r, story: await storyFor(r.address, r).catch(() => null) }; }
    onResult?.(r);
  }
  // a check row (and its track-record price) is kept only for a complete answer
  if (store && complete(r)) await saveRow(r, via, by).catch((e) => console.warn("[check] save", e.message));
  return r;
}

async function saveRow(r, via, by) {
  const row = { address: r.address, symbol: r.symbol, kind: r.kind, score: r.score, label: r.label, tone: r.tone, reasons: (r.reasons || []).map((x) => ({ tone: x.tone, text: String(x.short || x.text).slice(0, 160) })),
    at: Date.now(), via: ["x", "telegram", "web", "api", "watch"].includes(via) ? via : "web", by: by ? String(by).replace(/[^A-Za-z0-9_]/g, "").slice(0, 32) || null : null,
    // for the dashboard: the price at the check (since-check), the two sub-scores, the Gate (Buy) and the dev (dev record)
    p0: r.priceUsd ?? null, gatePassed: !!r.gatePassed, story: r.story?.status === "scored" ? { word: r.story.word, score: r.story.score } : null, sub: r.sub ? { exit: r.sub.exit, holders: r.sub.holders } : null, dev: r.coin?.dev ? lc(r.coin.dev) : null, launchpad: r.coin?.launchpad || null };
  await store.update(FILE, [], (rows) => {
    const a = Array.isArray(rows) ? rows : [];
    row.track = trackOf(row, r, a);
    a.push(row);
    rowsMemo = null;
    return a.slice(-MAX_ROWS);
  });
}

/* ---------- the dashboard: trending coins joined with their latest check, one request ---------- */
let rowsMemo = null;                         // { at, rows }: data/checks.json, read at most every 15 s
async function cachedRows() {
  if (rowsMemo && Date.now() - rowsMemo.at < 15_000) return rowsMemo.rows;
  const rows = store ? await store.readJson(FILE, []) : [];
  rowsMemo = { at: Date.now(), rows: Array.isArray(rows) ? rows : [] };
  return rowsMemo.rows;
}
/** The latest complete check per coin, with the price at the latest check that kept one. */
// the score a coin has right now (the answer in memory, else the latest saved check): Themis keeps it next to a team's reply
export async function scoreNow(address) {
  const A = getAddress(lc(address));
  const h = cached(A);
  if (h && h.kind === "coin" && h.score != null) return { score: h.score, label: h.label, checkedAt: h.checkedAt || null };
  const last = latestChecks(await cachedRows().catch(() => [])).get(lc(A));
  return last && last.score != null ? { score: last.score, label: last.label, checkedAt: last.at || null } : null;
}
export function latestChecks(rows) {
  const out = new Map();
  for (const r of rows || []) {
    if (r.kind !== "coin" || r.score == null) continue;
    const k = lc(r.address), prev = out.get(k);
    const p0 = r.p0 ?? r.track?.p0 ?? null;
    out.set(k, { ...r, p0: p0 ?? prev?.p0 ?? null, checks: (prev?.checks || 0) + 1 });
  }
  return out;
}
const pctChange = (now, then) => (now > 0 && then > 0 ? Math.round(((now / then - 1) * 100) * 10) / 10 : null);
/** A board row and its latest check, in the shape the dashboard draws (market numbers only as the board has them). */
export function joinRow(t, c) {
  const m = t || {};
  return {
    address: getAddress(lc(m.address || c?.address)), symbol: cleanSym(m.symbol || c?.symbol) || null, name: String(m.name || "").slice(0, 60) || null, launchpad: m.launchpad || c?.launchpad || null,
    stock: !!m.stock, mcapUsd: m.mcapUsd ?? null, priceUsd: m.priceUsd ?? null, change1h: m.change1h ?? null, change24h: m.change24h ?? null, volume24hUsd: m.volume24hUsd ?? null,
    txns24h: m.txns24h ?? null, liquidityUsd: m.realLiquidityUsd ?? m.liquidityUsd ?? null, holders: m.holders ?? null, bornAt: m.bornAt ?? m.createdAt ?? null, spark: Array.isArray(m.spark) ? m.spark : null,
    check: c ? { score: c.score, label: c.label, tone: c.tone, headline: c.reasons?.[0]?.text || null, exit: c.sub?.exit ?? null, holders: c.sub?.holders ?? null, gatePassed: !!c.gatePassed && !(c.reasons || []).some((x) => /liquidity was pulled|pulled (the )?liquidity|pull the pool/i.test(x.text || "")),
      at: c.at, checks: c.checks || 1, sinceCheck: pctChange(m.priceUsd, c.p0) } : null,
  };
}
const boardMemo = new Map();                  // key → { at, v }
/** GET /api/check/board: trending coins + their checks, the checks lists, and the side panels. Cached 20 s per view. */
export async function boardView({ sort = "volume", dir = "desc", launchpad = "all" } = {}, now = Date.now(), deps = {}) {
  const key = `${sort}:${dir}:${launchpad}`;
  const hit = boardMemo.get(key);
  if (!deps.market && hit && now - hit.at < 20_000) return hit.v;
  const M = deps.market || (await import("./market.mjs"));
  // "All" also carries the top Pons coins: Troya lives on Pons, but the 60 busiest coins were all Uniswap and Clanker pools,
  // so no Pons coin (not even $TROYA) and no Pons filter showed (owner, 27 Nov 2026)
  const [board, rows, ponsTop] = await Promise.all([M.getRobinhoodTokens({ sort, dir, launchpad, limit: 60 }).catch(() => null), deps.rows || cachedRows(),
    launchpad === "all" ? M.getRobinhoodTokens({ sort, dir, launchpad: "pons", limit: 20 }).catch(() => null) : null]);
  const latest = latestChecks(rows);
  const tokens = [...(board?.tokens || [])];
  const have = new Set(tokens.map((t) => lc(t.address)));
  for (const t of ponsTop?.tokens || []) if (!have.has(lc(t.address))) { tokens.push(t); have.add(lc(t.address)); }
  // $TROYA itself is always on the All view, scored like any other coin (it reads Some flags, with its own launch ring)
  const TROYA_CA = "0x1fa81ddaaac83240803b3f2d20595e40edc1a074";
  if (launchpad === "all" && !have.has(TROYA_CA)) { const t = M.indexRow?.(TROYA_CA); if (t) { tokens.push({ ...t, spark: M.sparkFor?.(TROYA_CA) || t.spark || null }); have.add(TROYA_CA); } }
  if (ponsTop?.tokens?.length && sort === "volume") tokens.sort((x, y) => (dir === "asc" ? 1 : -1) * ((x.volume24hUsd || 0) - (y.volume24hUsd || 0)));
  const trending = tokens.map((t) => joinRow(t, latest.get(lc(t.address))));
  // the checks lists: every coin checked this week, with the board's numbers when the board has the coin
  const week = [...latest.values()].filter((c) => now - c.at < WEEK);
  const withMarket = (c) => joinRow(M.indexRow?.(c.address) ? { ...M.indexRow(c.address), spark: M.sparkFor?.(c.address) || null } : { address: c.address, symbol: c.symbol }, c);
  const counts = new Map();
  for (const r of rows) if (r.kind === "coin" && now - r.at < WEEK) counts.set(lc(r.address), (counts.get(lc(r.address)) || 0) + 1);
  const day = new Map();
  for (const r of rows) if (r.kind === "coin" && r.score != null && now - r.at < 86400e3) day.set(lc(r.address), (day.get(lc(r.address)) || 0) + 1);
  const checks = {
    latest: [...week].sort((a, b) => b.at - a.at).slice(0, 40).map(withMarket),
    mostChecked: [...week].sort((a, b) => (counts.get(lc(b.address)) || 0) - (counts.get(lc(a.address)) || 0) || b.at - a.at).slice(0, 40).map((c) => ({ ...withMarket(c), weekChecks: counts.get(lc(c.address)) || 0 })),
    highest: [...week].sort((a, b) => b.score - a.score || b.at - a.at).slice(0, 40).map(withMarket),
    lowest: [...week].sort((a, b) => a.score - b.score || b.at - a.at).slice(0, 40).map(withMarket),
  };
  // side panels
  const live = [...runs.entries()].filter(([, v]) => !v.done).slice(0, 8).map(([a, v]) => { const t = M.indexRow?.(a); return { address: getAddress(a), symbol: cleanSym(t?.symbol) || null, startedAt: v.at }; });
  const seen = new Set();
  const sm = await storyMap();
  const just = [...rows].reverse().filter((r) => r.kind === "coin" && r.score != null && !seen.has(lc(r.address)) && seen.add(lc(r.address))).slice(0, 8)
    .map((r) => ({ address: getAddress(lc(r.address)), symbol: r.symbol, score: r.score, label: r.label, tone: r.tone, at: r.at, story: storyBrief(r, sm) }));
  const mostChecked24h = [...day.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([a, n]) => { const c = latest.get(a); return { address: getAddress(a), symbol: c?.symbol || null, score: c?.score ?? null, label: c?.label || null, tone: c?.tone || "grey", checks: n }; });
  // devs whose coins checked out: only from rows that kept the dev wallet (none before 27 Nov), so the panel can be empty
  const byDev = new Map();
  for (const c of latest.values()) if (c.dev) { const d = byDev.get(c.dev) || { dev: c.dev, coins: 0, good: 0 }; d.coins++; if (c.score >= 50) d.good++; byDev.set(c.dev, d); }
  const devs = [...byDev.values()].sort((a, b) => b.good - a.good || b.coins - a.coins).slice(0, 5).map((d) => ({ ...d, dev: getAddress(d.dev) }));
  // the launchpad filter lists every launchpad the market board has (with its coin count), not only those among these rows
  const pads = new Map();
  if (board?.counts) for (const [id, n] of Object.entries(board.counts)) { if (id !== "all" && n > 0) pads.set(id, n); }
  else for (const t of trending) if (t.launchpad) pads.set(t.launchpad, (pads.get(t.launchpad) || 0) + 1);
  // Check Watch: coins whose fee recipient, tax, code, owner or liquidity changed on chain, each checked again
  const changed = deps.market ? [] : await import("./checkwatch.mjs").then((m) => m.recentChanges(8)).catch(() => []);
  const v = {
    name: "Troya Check board", at: now, updatedAt: board?.updatedAt || null, total: board?.total ?? tokens.length, trending, checks, live, just, mostChecked24h, devs, changed,
    launchpads: [...pads.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ id, n })),
    windows: { change: ["1h", "24h"], volume: "24h", trades: "24h" },
    sorts: ["volume", "mcap", "change", "liquidity", "newest", "txns", "holders"],
    note: "Market numbers from Troya's Robinhood Chain board. A coin with no complete Troya Check reads Not checked; nothing is filled in.",
  };
  if (!deps.market) boardMemo.set(key, { at: now, v });
  if (boardMemo.size > 50) boardMemo.delete(boardMemo.keys().next().value);
  return v;
}
/** The coin page's extras: every check of this coin, the dev's record from stored checks, and the board's sparkline. */
/* ---------- F87 Nestor (V11 Penelope, 30 Nov 2026): coins like this ----------
 * Nestor, the old king of Pylos, told Telemachus how every captain's voyage home from Troy had ended. For a coin being read,
 * Troya counts how coins with the same pattern ended: graded coins (24 hours after their check: up, down, zero, could not be
 * sold) whose coin score was within 10 points of this one and, when both have a Story, whose Story was within 15. The latest
 * grade per coin, never this coin. A count, not a forecast: under 30 coins it says thin, under 5 it says nothing. */
function wilson95(k, n) { if (!n) return 0; const z = 1.96, p = k / n, d = 1 + (z * z) / n; return Math.max(0, (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d); }
export function coinsLike(r, rows) {
  if (!r || r.kind !== "coin" || r.score == null) return null;
  const st = r.story?.status === "scored" ? r.story.score : (r.story?.score ?? null);
  const latest = new Map();
  for (const x of rows || []) if (x?.kind === "coin" && x.score != null && x.track?.status === "graded" && x.track.result && lc(x.address) !== lc(r.address)) latest.set(lc(x.address), x);
  const like = [...latest.values()].filter((x) => Math.abs(x.score - r.score) <= 10 && (st == null || x.story?.score == null || Math.abs(x.story.score - st) <= 15));
  const n = like.length;
  if (n < 5) return { coins: n, thin: true, note: "Too few graded coins with this pattern yet to say how they ended." };
  const alive = like.filter((x) => ["up", "down"].includes(x.track.result)).length;
  return { coins: n, stillTrading: alive, wentToZero: like.filter((x) => x.track.result === "zero").length, couldNotSell: like.filter((x) => x.track.result === "not-sellable").length,
    rate: Math.round((alive / n) * 100), lowerBound: Math.round(wilson95(alive, n) * 100), thin: n < 30,
    rule: "graded coins whose coin score was within 10 points of this one (and their Story within 15), as they stood 24 hours after their own check. A count of how they ended, not a forecast for this coin." };
}
/* ---------- F85 Horn and Ivory (V11 Penelope, 30 Nov 2026): the real market, beside the screen one ----------
 * In Penelope's speech true dreams come through the gate of horn and false ones through the gate of ivory. A market cap on a
 * screen is only the last price times the supply; what you could actually get out is what the pools can take. From Sirens
 * (V10 F63, its own cache): the best price impact for selling $1,000 and $10,000 across every venue, the volume left after
 * the wash filters, and whether look-alike tokens use the same ticker. Shown only when Sirens has it ready (a short wait),
 * so the check page never waits on it. */
function realOf(sir) {
  if (!sir?.depth?.venues?.length) return null;
  const best = (usd) => { const xs = sir.depth.venues.flatMap((v) => (v.sell || []).filter((x) => x.sizeUsd === usd && x.ok && Number.isFinite(x.impactPct)).map((x) => x.impactPct)); return xs.length ? Math.round(Math.min(...xs) * 10) / 10 : null; };
  const s1k = best(1000), s10k = best(10000);
  if (s1k == null && s10k == null) return null;
  return { sell1k: s1k, sell10k: s10k, lookalikes: sir.family?.status === "done" ? (sir.family.members || []).length : null, family: sir.family?.headline || null, volume: sir.volume?.status === "done" ? sir.volume.headline || null : null, at: sir.checkedAt || null };
}
// never waits: the last Sirens read for the coin (10 minutes), and a fresh read started in the background when it is older
const realMemo = new Map(), realBusy = new Set();
function realMarket(A) {
  const k = lc(A), hit = realMemo.get(k);
  if ((!hit || Date.now() - hit.at > 10 * 60_000) && !realBusy.has(k)) {
    realBusy.add(k);
    import("./sirens.mjs").then((SI) => SI.sirens(A, { waitMs: 25_000 })).then((sir) => { realMemo.set(k, { at: Date.now(), v: realOf(sir) }); if (realMemo.size > 500) realMemo.delete(realMemo.keys().next().value); })
      .catch(() => {}).finally(() => realBusy.delete(k));
  }
  return hit?.v || null;
}
export async function enrich(r, deps = {}) {
  if (!r?.address) return r;
  const rows = deps.rows || (await cachedRows().catch(() => []));
  const k = lc(r.address);
  const history = rows.filter((x) => lc(x.address) === k && (x.score != null || x.kind !== "coin")).slice(-15).reverse().map((x) => ({ at: x.at, score: x.score, label: x.label, tone: x.tone, via: x.via }));
  const first = rows.find((x) => lc(x.address) === k && (x.p0 ?? x.track?.p0));
  let devRecord = null;
  const dev = r.coin?.dev ? lc(r.coin.dev) : null;
  if (dev) {
    const mine = [...latestChecks(rows).values()].filter((c) => c.dev === dev && lc(c.address) !== k);
    devRecord = { dev: getAddress(dev), checked: mine.length, good: mine.filter((c) => c.score >= 50).length, coins: mine.slice(0, 6).map((c) => ({ address: getAddress(lc(c.address)), symbol: c.symbol, score: c.score, tone: c.tone })) };
  }
  const M = deps.market || (await import("./market.mjs").catch(() => null));
  const spark = M?.sparkFor?.(r.address) || null;
  // idea D: who takes the creator fee and how much that wallet collected, and the deployer's other launches (not scored)
  const creator = deps.market ? null : await Promise.race([import("./creatorlens.mjs").then((m) => m.creatorLens(r.address)), sleep(6000).then(() => null)]).catch(() => null);
  const p0 = first ? first.p0 ?? first.track?.p0 : null;
  // idea E: since when Check Watch reads this coin and what changed on chain (each change triggered a fresh check)
  const watch = deps.market ? null : await import("./checkwatch.mjs").then((m) => m.watchOf(r.address)).catch(() => null);
  const real = r.kind === "coin" && r.score != null && !deps.rows ? realMarket(r.address) : null;
  return { ...r, like: coinsLike(r, rows), real, history, devRecord, creator: creator?.pons ? creator : null, watch, spark, sinceFirstCheck: first ? { at: first.at, change: pctChange(r.coin?.priceUsd ?? r.priceUsd, p0) } : null };
}

/* ---------- the track record: every tracked check graded at 1 hour and 24 hours (the rules fates.mjs uses) ---------- */
const H = 3600e3, DAY = 24 * H;
export const GRADE_ZERO = 0.1;                       // "went to zero": the 24 h price is at most 10% of the price at the check
// One graded check per coin per 24 hours, the first one: the same coin checked again an hour later is the same bet, and
// counting it twice would let a busy coin outweigh the rest. Stocks, majors and checks with no score are not graded.
export function trackOf(row, r, rows = []) {
  if (row.kind !== "coin" || row.score == null) return null;
  const dup = rows.some((x) => x.track && lc(x.address) === lc(row.address) && row.at - x.at < DAY && ["watching", "graded"].includes(x.track.status));
  if (dup) return { status: "dup" };
  if (r.notSellable) return { status: "watching", p0: r.priceUsd ?? null, notSellable: true };
  return r.priceUsd ? { status: "watching", p0: r.priceUsd } : { status: "no-price" };
}
/** One grading step for a tracked row (pure but for priceFn): fills p1h at 1 hour and grades at 24 hours. */
export async function gradeStep(row, now, priceFn, exitFn = null) {
  const t = row.track;
  if (!t || t.status !== "watching") return false;
  const age = now - row.at;
  let changed = false;
  if (t.notSellable && age >= DAY) { Object.assign(t, { status: "graded", result: "not-sellable", gradedAt: now }); return true; }
  if (t.p1h == null && !t.tried1h && age >= H) { t.tried1h = true; t.p1h = await priceFn(row.address).catch(() => null); changed = true; }
  if (age >= DAY) {
    const p = await priceFn(row.address).catch(() => null);
    // a pool that was pulled (Check Watch) or holds under $1k of real liquidity is "zero", whatever its last price says
    // (audit, 29 Nov 2026: DragonRiders was graded "up" after its liquidity was pulled)
    const exit = exitFn ? await exitFn(row.address).catch(() => null) : null;
    const gone = !!exit && (exit.pulled || (exit.liquidityUsd != null && exit.liquidityUsd < 1000));
    Object.assign(t, { p24h: p, status: "graded", gradedAt: now, ...(gone ? { exitAtGrade: exit } : {}), result: t.notSellable ? "not-sellable" : gone || !p || p <= t.p0 * GRADE_ZERO ? "zero" : p > t.p0 ? "up" : "down" });
    changed = true;
  }
  return changed;
}
const median = (a) => { if (!a.length) return null; const x = [...a].sort((p, q) => p - q), m = x.length >> 1; return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2; };
// a coin that could not be sold, or has no price left, counts as −100% in the median (as in Two Fates)
const change24 = (t) => (t.result === "not-sellable" || (t.result === "zero" && !(t.p24h > 0)) ? -100 : t.p0 > 0 && t.p24h > 0 ? (t.p24h / t.p0 - 1) * 100 : null);
export const SMALL_SAMPLE = 20;
/** The record by score band, from every graded row (nothing left out): GET /api/check/record. */
export function recordOf(rows, now = Date.now()) {
  const tracked = (rows || []).filter((x) => x.track && x.track.status !== "dup" && x.track.status !== "no-price" && x.score != null);
  const buckets = [[0, 24], [25, 49], [50, 74], [75, 100]].map(([lo, hi]) => {
    const inB = tracked.filter((x) => x.score >= lo && x.score <= hi);
    const graded = inB.filter((x) => x.track.status === "graded");
    const zero = graded.filter((x) => x.track.result === "zero" || x.track.result === "not-sellable").length;
    const ch = graded.map((x) => change24(x.track)).filter((v) => v != null);
    const label = bandOf(lo).label;
    return { band: `${lo}-${hi}`, label, tone: bandOf(lo).tone, tracked: inB.length, watching: inB.filter((x) => x.track.status === "watching").length, graded: graded.length,
      wentToZero: zero, notSellable: graded.filter((x) => x.track.result === "not-sellable").length, up24h: graded.filter((x) => x.track.result === "up").length,
      zeroPct: graded.length ? Math.round((zero / graded.length) * 1000) / 10 : null, median24h: ch.length ? Math.round(median(ch) * 10) / 10 : null,
      smallSample: graded.length < SMALL_SAMPLE };
  });
  const graded = buckets.reduce((s, b) => s + b.graded, 0);
  // the Story's own record (29 Nov 2026): the same 24-hour grades, grouped by the Story word the check carried, so the page can
  // show whether HOLLOW, FAKE and SCAM coins really die more often than REAL ones
  const STORY_ORDER = ["REAL", "MOSTLY REAL", "PARTLY REAL", "UNPROVEN", "HOLLOW", "FAKE", "SCAM"];
  const byStory = STORY_ORDER.map((word) => {
    const inW = tracked.filter((x) => x.story?.word === word);
    const g = inW.filter((x) => x.track.status === "graded");
    const zero = g.filter((x) => x.track.result === "zero" || x.track.result === "not-sellable").length;
    const ch = g.map((x) => change24(x.track)).filter((v) => v != null);
    return { word, tracked: inW.length, graded: g.length, wentToZero: zero, zeroPct: g.length ? Math.round((zero / g.length) * 1000) / 10 : null,
      median24h: ch.length ? Math.round(median(ch) * 10) / 10 : null, smallSample: g.length < SMALL_SAMPLE };
  }).filter((x) => x.tracked > 0);
  return {
    name: "Troya Check record", buckets, byStory, graded, watching: buckets.reduce((s, b) => s + b.watching, 0), at: now,
    note: !graded ? "No check has been graded yet: the first grades come 24 hours after the first checks." : graded < SMALL_SAMPLE * 2 ? `Only ${graded} check${graded === 1 ? "" : "s"} graded so far: too few to read much into yet.` : null,
    rules: "Every scored check of a coin is tracked, one per coin per 24 hours (the first). Its price at the check is compared with the price 1 hour and 24 hours later. Went to zero: the 24 h price is 10% of the price at the check or less, or there is no price any more. A coin the Gate could not sell in its test sell counts as a full loss. Checks with no price at the check are left out. Every graded check is counted; nothing is picked. What the price did, not a forecast or advice.",
  };
}
async function priceNow(a) {
  const M = await import("./market.mjs");
  const r = await M.getRobinhoodToken(a);
  const p = r?.pons;
  if (p && !p.graduated && p.priceInPair > 0 && p.pair?.address === "native") { const eu = Number(await M.getEthUsd()) || 0; if (eu) return p.priceInPair * eu; }
  const v = Number(r?.token?.priceUsd);
  return v > 0 ? v : null;
}
let grading = false;
// what is left to sell into at grading time: Check Watch's pulled mark and the real liquidity now
async function exitNow(a) {
  const pulled = await import("./checkwatch.mjs").then((m) => m.pulledOf(a)).catch(() => null);
  const tok = await import("./market.mjs").then((M) => M.getRobinhoodToken(a)).then((x) => x?.token || x).catch(() => null);
  return { pulled: !!(pulled && pulled.from > 0), liquidityUsd: tok ? (tok.realLiquidityUsd ?? tok.liquidityUsd ?? null) : null };
}
async function gradeTick(now = Date.now()) {
  if (grading || !store) return;
  grading = true;
  try {
    const rows = await store.readJson(FILE, []);
    const due = new Map();                       // address → the price read once this round
    const price = (a) => { const k = lc(a); if (!due.has(k)) due.set(k, priceNow(a).catch(() => null)); return due.get(k); };
    const results = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row.track?.status !== "watching") continue;
      const copy = { ...row, track: { ...row.track } };
      if (await gradeStep(copy, now, price, exitNow)) results.set(`${row.address}:${row.at}`, copy.track);
    }
    if (results.size) await store.update(FILE, [], (a) => { for (const x of Array.isArray(a) ? a : []) { const t = results.get(`${x.address}:${x.at}`); if (t) x.track = t; } return a; });
  } catch (e) { console.warn("[check] grade", e.message); }
  finally { grading = false; }
}

/** Recent checks and this week's boards, from data/checks.json. */
export async function dashboard(now = Date.now()) {
  const rows = store ? await store.readJson(FILE, []) : [];
  const all = Array.isArray(rows) ? rows : [];
  const week = all.filter((r) => now - r.at < WEEK);
  const latest = new Map();                 // address → its latest row this week
  for (const r of week) latest.set(lc(r.address), r);
  const coins = [...latest.values()].filter((r) => r.kind === "coin" && r.score != null);
  const counts = new Map();
  for (const r of week) if (r.kind === "coin" || r.kind === "stock" || r.kind === "major") counts.set(lc(r.address), (counts.get(lc(r.address)) || 0) + 1);
  const sm = await storyMap();
  const view = (r) => ({ address: r.address, symbol: r.symbol, kind: r.kind, score: r.score, label: r.label, tone: r.tone, reason: r.reasons?.[0]?.text || null, at: r.at, via: r.via, story: storyBrief(r, sm) });
  const seen = new Set();
  const recent = [...all].reverse().filter((r) => r.kind !== "unknown" && !seen.has(lc(r.address)) && seen.add(lc(r.address))).slice(0, 30).map(view);
  return {
    name: "Troya Check", total: all.length, thisWeek: week.length, coinsThisWeek: coins.length, recent,
    safest: [...coins].sort((a, b) => b.score - a.score || b.at - a.at).slice(0, 10).map(view),
    flagged: [...coins].sort((a, b) => a.score - b.score || b.at - a.at).slice(0, 10).map(view),
    mostChecked: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([a, n]) => ({ ...view(latest.get(a)), checks: n })),
    bands: BANDS, weights: WEIGHTS, caps: CAPS, penalties: PENALTIES, method: METHOD.version, at: now,
    note: "Automated checks, not an audit. A score is a snapshot of what Troya read from the chain at that moment, never a safe stamp.",
  };
}

/** What the API and the tools hand out. */
// a score a token team has contested by email (team@troya.codes): marked "disputed" while the team reviews it (holder review
// idea J, 27 Nov 2026). The score itself stays as read from the chain; the mark only says a review is open.
let disputes = {};
async function loadDisputes() { try { const d = store ? await store.readJson("check-disputes.json", {}) : {}; disputes = d && typeof d === "object" ? d : {}; } catch { /* keep the last list */ } }
export const disputeOf = (address) => { const d = disputes[lc(address)]; return d ? { status: "disputed", since: d.since || null, note: d.note || null } : null; };
export function publicResult(r) {
  const A = r.address;
  return { ...r, dispute: disputeOf(A), reply: themisOf(A), page: `${SITE}/check/${A}`, card: `${SITE}/api/check/${A}/card.png`, swap: r.gatePassed ? `${SITE}/agent#/swap?out=${A}` : null,
    note: "Automated checks, not an audit. A snapshot from the chain at checkedAt; a coin can change after a check. Never a safe stamp and never advice to buy." };
}

/* ---------- X and Telegram ---------- */
const ADDR_RE = /0x[0-9a-fA-F]{40}/;
const TICKER_RE = /\$([A-Za-z][A-Za-z0-9]{0,15})\b/;
const CHECK_WORD = /\b(?:re-?check|check|cek|scan)\b/i;   // "cek" for the Indonesian members, "scan" as people write it
// a safety question names the coin or the account itself: "is @account safe?", "is $TICKER legit?", "is 0x… a rug?"
const SAFE_Q = /\bis\s+(?:@[A-Za-z0-9_]{1,15}|\$[A-Za-z][A-Za-z0-9]{0,15}|0x[0-9a-fA-F]{40})\s+(?:safe|legit|a\s+scam|a\s+rug|rugging|a\s+honeypot|ok)\b/i;
const HANDLE_RE = /\b(?:check|cek|scan)\s+(?:this\s+|out\s+|on\s+)?@([A-Za-z0-9_]{1,15})\b|\bis\s+@([A-Za-z0-9_]{1,15})\s+(?:safe|legit|a\s+scam|a\s+rug|rugging|a\s+honeypot|ok)\b/i;
const OWN_X = new Set(["agentsentry"]);   // "check @Troyaagent" is allowed: it is the demo everyone can try
// "check your DMs", "check my profile", "check out our project" with no coin: not a check request
const NOT_A_CHECK = /\b(?:check|cek|scan)\s+(?:your|my|our|the)\s+(?:dms?|inbox|profile|bio|page|website|site|link|pinned|post|tweet)\b/i;
export const mentionsCheck = (text) => (CHECK_WORD.test(String(text || "")) || SAFE_Q.test(String(text || ""))) && !NOT_A_CHECK.test(String(text || ""));
/** "@Troyaagent check 0x…" → { address } · "check $TICKER" → { ticker } · "check" under a post with a CA → { address, fromParent }. */
// a request, not a sentence that happens to hold the word (a review saying "let Troya check the route… $TROYA" got a
// score reply, 27 Nov 2026): "check" opens the post after its @mentions, follows @Troyaagent, or sits right before the coin.
// Exported for the link path in xsocial.mjs (6 Dec 2026: "Let's use @Troyaagent cluster map to check the top 50 holders"
// with a troya.codes link was read as "check this website" and got a confused reply).
export function asksCheck(text) {
  const t = String(text || "").replace(/https?:\/\/\S+/g, " ");
  if (!mentionsCheck(t)) return false;
  const lead = t.replace(/^(?:\s*@\w+)+/, "").trim();
  return /^(?:re-?check|check|cek|scan)\b/i.test(lead) || /@troyaagent\s+(?:re-?check|check|cek|scan)\b/i.test(t) || /\b(?:check|cek|scan)\s+(?:this\s+|out\s+|on\s+)?(?:\$[A-Za-z]|0x[0-9a-fA-F]{40}|@[A-Za-z0-9_]|https?:|[a-z0-9-]+\.[a-z]{2,})/i.test(String(text || ""))
    || /\b(?:(?:can|could|would|will)\s+(?:you|u)\s+(?:please\s+|pls\s+)?|please\s+|pls\s+|plz\s+)(?:check|cek|scan)\b/i.test(t) || SAFE_Q.test(t);
}
export function parseCheckRequest(text, parent = null) {
  const t = String(text || "").replace(/https?:\/\/\S+/g, " ");
  if (!mentionsCheck(t)) return null;
  if (!asksCheck(text)) return null;
  const a = ADDR_RE.exec(t)?.[0];
  if (a) return { address: getAddress(a.toLowerCase()) };
  const tk = TICKER_RE.exec(t)?.[1];
  if (tk) return { ticker: tk };
  // "check @account" (owner, 28 Nov 2026): a ticker can be copied by anyone, an X account cannot
  const hm = HANDLE_RE.exec(t), hd = hm?.[1] || hm?.[2];
  if (hd && !OWN_X.has(hd.toLowerCase())) return { handle: hd };
  // under Troya's own check reply: the coin of its troya.codes/check link (its $TICKER may be shared by other contracts)
  const own = /troya\.codes\/check\/(0x[0-9a-fA-F]{40})/i.exec(String(parent || ""))?.[1];
  if (own) return { address: getAddress(own.toLowerCase()), fromParent: true };
  const pa = ADDR_RE.exec(String(parent || "").replace(/https?:\/\/\S+/g, " "))?.[0];
  if (pa) return { address: getAddress(pa.toLowerCase()), fromParent: true };
  return null;
}

/** A $TICKER → one contract, or why not: { address } | { none: true } | { many: n, oldest } */
export async function resolveTicker(ticker) {
  const M = await import("./market.mjs");
  const S = await import("./sentry.mjs").catch(() => null);
  const key = (x) => { try { return S.tickerKey(x); } catch { return lc(x).replace(/[^a-z0-9]/g, ""); } };
  const k = key(ticker);
  const res = await M.searchCoins(ticker, 30).catch(() => null);
  const same = (res?.coins || []).filter((c) => ["coin", "stock", "major"].includes(c.kind) && c.address && /^0x/.test(c.address) && key(c.symbol) === k);
  if (!same.length) return { none: true };
  const official = same.find((c) => c.official) || (same.filter((c) => c.kind !== "coin").length === 1 ? same.find((c) => c.kind !== "coin") : null);
  if (official || same.length === 1) return { address: getAddress((official || same[0]).address) };
  const T = await import("./tokenage.mjs");
  const births = await Promise.all(same.map((c) => T.bornAt(c.address, { waitMs: 3000 }).catch(() => null)));
  const dated = same.map((c, i) => ({ c, at: births[i] })).filter((x) => x.at).sort((a, b) => a.at - b.at);
  return { many: same.length, oldest: dated[0] ? getAddress(dated[0].c.address) : null };
}

/** An X account -> its coin on Robinhood Chain. The account's own bio and pinned post come first (only the account can write
 * there); the coins whose listing names the account come second, as a hint only (anyone can list any account).
 * -> { address, where, account } | { many, list, account } | { listed: [address], account } | { none: true, why, account } */
export async function resolveHandle(handle) {
  const h = String(handle || "").replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) return { none: true, why: "that is not an X account" };
  const X = await import("./xsocial.mjs").catch(() => null);
  const acct = X?.accountAddresses ? await X.accountAddresses(h).catch((e) => ({ error: e.message })) : { error: "X is not ready" };
  if (acct?.notFound) return { none: true, why: "no X account has that name", account: null };
  const account = acct && !acct.error && !acct.capped ? acct : null;
  const M = await import("./market.mjs");
  const coins = (await chainCoins(acct?.addresses || [], M, { limit: 6 })).map((r) => r.address);
  if (coins.length === 1) return { address: coins[0], where: acct.inBio?.includes(lc(coins[0])) ? "bio" : "pinned post", account };
  if (coins.length > 1) return { many: coins.length, list: coins, account };
  // many projects post their contract in a recent post rather than the bio: the 5 newest posts (the "reads" budget)
  if (account && !account.protected && X?.recentAddresses) {
    const recent = await X.recentAddresses(account.id).catch(() => []);
    const rc = (await chainCoins(recent, M, { limit: 6 })).map((r) => r.address);
    if (rc.length === 1) return { address: rc[0], where: "recent posts", account };
    if (rc.length > 1) return { many: rc.length, list: rc, account };
  }
  // big projects rarely show their contract on X (PONS, CASHCAT, ORBIO, 28 Nov 2026): the coin whose own listing (Pons
  // profile or DexScreener) names this account. Anyone can list any account, so with several the deepest one is taken only
  // when it dwarfs the rest (10x the money in its pools), and the answer says the account itself shows no contract
  let listed = [...new Set((M.coinsLinkedToX?.(h) || []).map((a) => getAddress(lc(a))))];
  // not in the index (a coin missing from the board, CASHCAT and ORBIO on 28 Nov 2026): search coins by the account's display
  // name and by its handle without the usual suffixes, and keep only those whose own listing names this very account
  if (!listed.length) {
    let stem = h;
    for (let i = 0; i < 3; i++) stem = stem.replace(HANDLE_TAIL, "");
    const words = String(account?.name || "").replace(/[^A-Za-z0-9 ]+/g, " ").trim().split(/\s+/).filter((w) => w.length >= 3);
    listed = await coinsByName([stem, words.join(" "), words[0]], M, "x", h).catch(() => []);
  }
  if (listed.length === 1) return { address: listed[0], where: "listing", others: 0, account };
  if (listed.length > 1) {
    const rows = (await chainCoins(listed, M)).map((r) => ({ a: r.address, liq: Number(r.token.realLiquidityUsd ?? r.token.liquidityUsd ?? 0) || 0 }));
    if (!rows.length) return { listed, account };
    rows.sort((x, y) => y.liq - x.liq);
    if (rows[0].liq >= 1000 && rows[0].liq >= 10 * (rows[1]?.liq || 0)) return { address: rows[0].a, where: "listing", others: listed.length - 1, account };
    return { listed, account };
  }
  return { none: true, why: acct?.capped ? "Troya's X lookups for today are used up" : acct?.error ? "the account could not be read just now" : "its bio, pinned post and recent posts show no Robinhood Chain contract, and no coin's own listing names it", account };
}
/** Up to 8 candidate addresses read side by side, each given at most 12 s: the Robinhood Chain coins among them, with their
 * listing (a launchpad's page carries dozens of contracts; one by one that ran past Cloudflare's 100 s, 28 Nov 2026). */
async function chainCoins(addrs, M, { limit = 8, ms = 12_000 } = {}) {
  const list = [...new Set((addrs || []).map((a) => lc(a)).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))].slice(0, limit);
  const rows = await Promise.all(list.map((a) => Promise.race([M.getRobinhoodToken(a).then((x) => x?.token || x).catch(() => null), sleep(ms).then(() => null)]).then((t) => ({ a, t }))));
  return rows.filter((r) => r.t && (r.t.symbol || r.t.name)).map((r) => ({ address: getAddress(r.a), token: r.t }));
}
const siteHost = (u) => { try { return new URL(/^https?:/i.test(String(u || "")) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
/** Coins found by name whose own listing matches: the X account (match: "x") or the website host (match: "site"). */
async function coinsByName(queries, M, match, want) {
  const handleOf = (tw) => { const m = /(?:x|twitter)\.com\/(?:#!\/)?@?([A-Za-z0-9_]{1,15})/i.exec(String(tw || "")); return lc(m ? m[1] : String(tw || "").replace(/^@/, "")); };
  const cands = new Set();
  for (const q of [...new Set(queries.map((x) => String(x || "").trim()).filter((x) => x.length >= 3))].slice(0, 3)) {
    const r = await Promise.race([M.searchCoins(q, 10).catch(() => null), sleep(10_000).then(() => null)]);
    for (const c of r?.coins || []) if (c.kind === "coin" && /^0x[0-9a-fA-F]{40}$/.test(c.address || "")) cands.add(lc(c.address));
    if (cands.size >= 8) break;
  }
  const rows = await chainCoins([...cands], M);
  return rows.filter((r) => (match === "x" ? r.token.twitter && handleOf(r.token.twitter) === lc(want) : r.token.website && siteHost(r.token.website) === want)).map((r) => r.address);
}
const WAYS_X = `Reply "check" with the contract (0x…), the project's X account (@name) or its website.`;
const WAYS_TG = "Send /check with the contract (0x…), the project's X account (@name) or its website.";
const SOCIAL_HOST = /(^|\.)(x\.com|twitter\.com|t\.me|telegram\.me|discord\.(gg|com)|youtube\.com|youtu\.be|instagram\.com|tiktok\.com|facebook\.com|medium\.com|github\.com|linktr\.ee|dexscreener\.com|geckoterminal\.com|coingecko\.com|t\.co)$/i;
/** A website the user handed over (a project with no X account, or one people only know by its site), or null. */
export function siteOf(raw) {
  const v = String(raw || "").trim().replace(/[)\].,;!?'"]+$/, "");
  if (!v || /^0x[0-9a-fA-F]{40}$/.test(v) || /^@/.test(v)) return null;
  if (!/^https?:\/\//i.test(v) && !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}(\/\S*)?$/i.test(v)) return null;
  try { const u = new URL(/^https?:/i.test(v) ? v : `https://${v}`); const host = u.hostname.toLowerCase().replace(/^www\./, ""); if (!host.includes(".") || SOCIAL_HOST.test(host) || host === "troya.codes") return null; return { url: u.href, host }; } catch { return null; }
}
/** A website → its coin on Robinhood Chain: the contracts the page itself shows first, then the coins whose listing names
 * the site, then the X account the site links to. → the same shapes as resolveHandle, with where "website" | "site listing". */
export async function resolveSite(raw) {
  const site = siteOf(raw);
  if (!site) return { none: true, why: "that is not a website Troya can read" };
  const M = await import("./market.mjs");
  const CL = await import("./checkclaims.mjs");
  const page = await CL.safeFetch(site.url, { max: 1_500_000, timeoutMs: 9000 }).catch(() => null);
  let html = page?.ok ? String(page.text || "") : "";
  // a site built in JavaScript shows its contract only once it runs: read it in the real browser too (troya-render)
  if (!/0x[0-9a-fA-F]{40}/.test(html)) {
    const shown = await CL.renderPage(site.url).catch(() => null);
    if (shown?.ok) html += `\n${shown.text || ""}\n${(shown.links || []).map((l) => l.href).join("\n")}`;
  }
  const found = [...new Set((html.match(/0x[0-9a-fA-F]{40}/g) || []).map(lc))];
  const coins = (await chainCoins(found, M)).map((r) => r.address);
  if (coins.length === 1) return { address: coins[0], where: "website", site: site.host };
  if (coins.length > 1) return { many: coins.length, list: coins, site: site.host };
  let listed = [...new Set((M.coinsLinkedToSite?.(site.host) || []).map((a) => getAddress(lc(a))))];
  // a site built in JavaScript shows nothing in its HTML (orbio.so): search coins by the domain's name and keep those whose
  // own listing names this very site
  if (!listed.length) listed = await coinsByName([site.host.split(".")[0], site.host.split(".").slice(0, -1).join(" ")], M, "site", site.host).catch(() => []);
  if (listed.length === 1) return { address: listed[0], where: "site listing", site: site.host };
  if (listed.length > 1) return { listed, site: site.host };
  // the site's own X link: then the account path (its bio, pinned post, recent posts, the coin that lists it)
  const xh = (html.match(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?=["'\/?#\s])/gi) || [])
    .map((u) => /(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})/i.exec(u)[1]).find((h) => !/^(?:home|i|intent|share|search|hashtag|troyaagent)$/i.test(h));
  if (xh) { const r = await resolveHandle(xh); if (r.address || r.many || r.listed) return { ...r, site: site.host, viaX: xh }; }
  return { none: true, why: page?.ok ? "the site shows no Robinhood Chain contract and no coin's listing names it" : "the site could not be read just now", site: site.host };
}
const HANDLE_TAIL = /(?:dotso|dotfamily|dotxyz|dotfun|dotai|dotapp|dot[a-z]{2,6}|official|token|coin|onrh|onrobinhood|robinhood|_?rh|hq|app|xyz|labs|_+)$/i;
const compact = (n) => { if (n == null) return null; const f = (v, u) => `${v.toFixed(1).replace(/\.0$/, "")}${u}`; return n >= 1e12 ? f(n / 1e12, "T") : n >= 1e9 ? f(n / 1e9, "B") : n >= 1e6 ? f(n / 1e6, "M") : n >= 1e3 ? f(n / 1e3, "K") : String(Math.round(n)); };
const ageOf = (iso) => { const d = (Date.now() - Date.parse(iso || "")) / 86400_000; if (!(d >= 0)) return null; const n = d < 60 ? Math.max(1, Math.round(d)) : d < 730 ? Math.round(d / 30.4) : Math.round(d / 365); const u = d < 60 ? "day" : d < 730 ? "month" : "year"; return `${n} ${u}${n === 1 ? "" : "s"} old`; };
/** The X answer for "check @account": the coin's verdict, then the account and the chart in one line each, the link last. */
export function handleReplyText(r, res, tok, opts = {}) {
  const link = `${SITE}/check/${r.address}`;
  if (LONG_X && r.kind === "coin" && r.score != null) {
    const from = res.where === "website" ? `the coin its website (${res.site}) shows` : res.where === "site listing" ? `the coin whose own listing names ${res.site}` : res.viaX ? `the coin of @${res.viaX}, the X account ${res.site} links to` : res.where === "listing" ? "the coin whose own listing names this account" : `the coin this account shows in its ${res.where}`;
    const a = res.account;
    const acct = a ? `Account: ${[ageOf(a.created), a.followers != null ? `${compact(a.followers)} followers` : null, a.verified ? "verified" : "not verified"].filter(Boolean).join(", ")}` : null;
    const ch = tok?.change24h != null ? `${tok.change24h > 0 ? "+" : ""}${Number(tok.change24h).toFixed(1)}% in 24 h` : null;
    return xRichText(r, [`Found: ${from}.`, acct, ch ? `Chart: ${ch}` : null].filter(Boolean), opts);
  }
  if (r.kind === "unknown") return `The contract ${res.where === "listing" ? "that lists this account" : `this account shows in its ${res.where}`} is not a coin Troya can read on Robinhood Chain.\n${link}`;
  const verdict = r.kind === "stock" ? "a tokenized stock, so it gets no meme-coin score" : r.kind === "major" ? "a major token, so it gets no meme-coin score"
    : r.score == null ? "too few checks could be read just now" : `${lc(r.label)} (${r.score}/100)`;
  const from = res.where === "website" ? `the coin its website (${res.site}) shows` : res.where === "site listing" ? `the coin whose own listing names ${res.site} (the site shows no contract itself)` : res.viaX ? `the coin of @${res.viaX}, the X account ${res.site} links to` : res.where === "listing" ? `the coin whose own listing names this account (the account shows no contract itself${res.others ? `; ${res.others} smaller coin${res.others === 1 ? "" : "s"} also list it` : ""})` : `the coin this account shows in its ${res.where}`;
  const lines = [`${tagOf(r)}, ${from}: ${verdict}.`];
  const storyAt = r.story?.status === "scored" ? lines.push(`Story: ${lc(r.story.word)} (${r.story.score}/100).`) - 1 : -1;
  const a = res.account;
  if (a) lines.push(`Account: ${[ageOf(a.created), a.followers != null ? `${compact(a.followers)} followers` : null, a.verified ? "verified" : "not verified"].filter(Boolean).join(", ")}.`);
  if (tok) {
    const ch = tok.change24h != null ? `${tok.change24h > 0 ? "+" : ""}${Number(tok.change24h).toFixed(1)}% in 24 h` : null;
    const liq = tok.realLiquidityUsd ?? tok.liquidityUsd ?? null;
    const bits = [tok.mcapUsd ? `market cap $${compact(tok.mcapUsd)}` : null, liq != null ? `liquidity $${compact(liq)}` : null, ch].filter(Boolean);
    if (bits.length) lines.push(`Chart: ${bits.join(", ")}.`);
  }
  if (r.headline && !/liquidity|market cap/i.test(r.headline)) lines.push(`${noDot(r.headline)}.`);
  // one cashtag at most; drop the reason, then the chart, until it fits beside the 23-character link
  const fit = (ls) => { let tags = 0; return ls.join("\n").replace(/\$(?=[A-Za-z])/g, () => (tags++ ? "" : "$")); };
  let body = fit(lines);
  while (body.length > 280 - X_URL_LEN - 1 && lines.length > 1 + (storyAt > 0 ? 1 : 0)) { lines.pop(); body = fit(lines); }
  // the Story's own sentence fills what room is left (clipped at a word), after the score words that always stay
  if (storyAt > 0 && r.story.headline) {
    const room = 280 - X_URL_LEN - 1 - body.length - 1;
    const h = noDot(r.story.headline);
    if (room > 30) { lines[storyAt] += ` ${h.length + 1 <= room ? `${h}.` : `${h.slice(0, room - 1).replace(/\s+\S*$/, "")}…`}`; body = fit(lines); }
  }
  return `${body}\n${link}`;
}

// a symbol as one X cashtag only when it is a plain ticker; anything else is written as the short address
const tagOf = (r) => (/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(r.symbol || "") ? `$${r.symbol}` : short(r.address));
const X_URL_LEN = 23;                          // X counts every link as 23 characters
/** The one-line reply on X (under 280 characters, at most one cashtag, the link on its own line, no media). */
/* ---------- the full reply on X (owner, 29 Nov 2026: "lengkap dan asik", the way larpcheck answers) ----------
 * @Troyaagent has X Premium (blue), so a reply may run past 280 characters. One line with the total, the story and the coin,
 * one sentence, then what Troya found (red flags, what it could not confirm, what it saw working), the story's own sentence,
 * the holders and the chart, and the full check last (X draws the card from that link). One cashtag at most (X refuses more). */
const LONG_X = process.env.X_LONG_POSTS !== "0";
export const totalOf = (r) => (r?.score != null && r.story?.status === "scored" ? Math.round((r.score + r.story.score) / 2) : null);
const firstSentence = (t, n = 110) => { const v = String(t || "").replace(/\s+/g, " ").trim(); const m = /^(.+?[.!?])(\s|$)/.exec(v); const x = (m ? m[1] : v).replace(/[.!?]$/, ""); return x.length > n ? `${x.slice(0, n - 1).replace(/\s+\S*$/, "")}…` : x; };
/* the real contract in the reply's second line (owner, 30 Nov 2026: replies that carry a coin's CA show in GMGN's X Tracker,
 * and people want to know the CA is the right one). Second line, not last: for a long post X hands other apps only the first
 * 280 characters as the post's text. Each "same as" is only what was read: the website naming this exact contract (the
 * Story), the project's X account showing it (bio, pinned or recent posts), and the launchpad the coin was born on. */
// "Weakest spot: X", "1 red flag: X", "Amber: X" are X with a label in front ($GREM, 30 Nov 2026: "1 red flag:" in the list,
// and the change block called a flag "gone" that was still there under that label)
const flagBare = (x) => String(x || "").replace(/^(?:(?:weak(?:est)? spot(?: \(heel\))?|\d+ (?:red|amber) flags?|amber|red)\s*:\s*)+/i, "");
const PAD_NAME = { pons: "Pons", bankr: "Bankr", clanker: "Clanker", long: "Long", uniswap: "Uniswap" };
export function caLine(r, xShows = false) {
  if (!r?.address) return null;
  const st = r.story?.status === "scored" ? r.story : null;
  const site = !!(st?.checked || []).some((c) => c.status === "pass" && /names this exact contract/i.test(c.text || ""));
  const copy = !!(st?.checked || []).some((c) => c.status === "fail" && /names a different .* contract/i.test(c.text || ""));
  const same = [site ? "its website" : null, xShows ? "its X" : null].filter(Boolean);
  const lp = String(r.coin?.launchpad || "").toLowerCase(), pad = PAD_NAME[lp] || null;
  const bits = [copy ? "careful: its website names a different contract" : null, same.length ? `same CA as on ${same.join(" and ")}` : null,
    pad ? (lp === "uniswap" ? "trades on Uniswap" : `launched on ${pad}`) : null].filter(Boolean);
  return `CA ${getAddress(lc(r.address))}${bits.length ? ` · ${bits.join(" · ")}` : ""}`;
}
/** does the coin's own X account show this contract (from the profile Troya already keeps; no extra X call) */
async function xShowsCa(A, handle = null) {
  const h = handle || (await projectHandleOf(A).catch(() => null));
  if (!h) return false;
  const X = await import("./xsocial.mjs").catch(() => null);
  const prof = X?.keptProfile ? await X.keptProfile(h).catch(() => null) : null;
  return !!prof && JSON.stringify(prof).toLowerCase().includes(lc(A));
}
export function xRichText(r, extras = [], opts = {}) {
  const link = `${SITE}/check/${r.address}`;
  const st = r.story?.status === "scored" ? r.story : null, total = totalOf(r);
  const head = st ? `${tagOf(r)} · TOTAL ${total}/100 · STORY: ${st.word} ${st.score} · COIN: ${String(r.label || "").toUpperCase()} ${r.score}`
    : `${tagOf(r)} · COIN: ${String(r.label || "").toUpperCase()} ${r.score}/100`;
  const f = r.findings || [];
  // one line per thing: "Weakest spot: X" (Heel) is the same as the dev-side line X, so the prefix goes and lines that start
  // the same are kept once ($ZKEDGE, 30 Nov 2026, listed the dev wallet's sale twice)
  const bare = flagBare;
  const keyOf = (x) => bare(x).toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 44);
  const uniq = (xs) => { const seen = new Set(); return xs.map((x) => firstSentence(bare(x))).filter((x) => x && !seen.has(keyOf(x)) && seen.add(keyOf(x))); };
  // a finding marked risk is a red flag only when its part did not read as a plain note: "$5.3K of liquidity and 118 holders"
  // is a warn on the coin's own reasons and was listed as a red flag on a coin scored 95
  const toneOf = (title) => (r.reasons || []).find((x) => title && String(x.text || "").startsWith(`${title}:`))?.tone;
  const flags = uniq([...(r.reasons || []).filter((x) => x.tone === "bad" || x.tone === "risky").map((x) => x.short || x.text), ...f.filter((x) => x.kind === "risk" && !/^(passed|clear|no )/i.test(String(x.text || "").trim()) && !["warn", "good", "grey"].includes(toneOf(x.title))).map((x) => x.text)]).slice(0, 3);
  const unsure = uniq([...(st?.checked || []).filter((c) => c.status === "warn").map((c) => c.text), ...f.filter((x) => x.kind === "missing").map((x) => x.text)]).slice(0, 2);
  const seen = uniq([...(st?.checked || []).filter((c) => c.status === "pass").map((c) => c.text), ...f.filter((x) => x.kind === "works").map((x) => x.text)]).slice(0, 2);
  const k = r.coin || {};
  const facts = [k.holders != null ? `${compact(k.holders)} holders` : null, k.liquidityUsd != null ? `liquidity $${compact(k.liquidityUsd)}` : null, k.mcapUsd != null ? `market cap $${compact(k.mcapUsd)}` : null].filter(Boolean);
  const blocks = [
    [head, caLine(r, !!opts.xShows), `${noDot(st?.headline ? firstSentence(st.headline, 200) : r.headline)}.`].filter(Boolean),
    flags.length ? ["Red flags:", ...flags.map((x) => `- ${x}`)] : null,
    unsure.length ? ["Couldn't confirm yet:", ...unsure.map((x) => `- ${x}`)] : null,
    seen.length ? ["Seen working:", ...seen.map((x) => `- ${x}`)] : null,
    extras.length ? extras : null,
    facts.length ? [`On chain: ${facts.join(" · ")}`] : null,
    ["Two reads: the story (is the project real) and the coin (can you exit, who holds it). Automated checks, not an audit.", link],
  ].filter(Boolean);
  let tags = 0;
  return blocks.map((b) => b.join("\n")).join("\n\n").replace(/\$(?=[A-Za-z])/g, () => (tags++ ? "" : "$")).slice(0, 3800);
}
export function xReplyText(r, opts = {}) {
  if (LONG_X && r.kind === "coin" && r.score != null) return xRichText(r, [], opts);
  const link = `${SITE}/check/${r.address}`;
  if (r.kind === "unknown") return `${noDot(r.headline)}.`;
  let head;
  if (r.kind === "stock" || r.kind === "major") head = `${tagOf(r)} is ${r.kind === "stock" ? "a tokenized stock" : "a major token"} on Robinhood Chain, not a launch, so it gets no meme-coin score.`;
  else if (r.score == null) head = `${tagOf(r)}: too few checks could be read just now. Try again in a minute.`;
  // the verdict in plain words first, then the score (Xivor, 26 Nov 2026)
  else if (r.story?.status === "scored") head = `${tagOf(r)}: coin ${lc(r.label)} ${r.score}/100 · story ${lc(r.story.word)} ${r.story.score}/100. ${noDot(r.story.headline || r.headline)}.`;
  else head = `${tagOf(r)}: ${lc(r.label)} (${r.score}/100). ${noDot(r.headline)}.`;
  let tags = 0;
  head = head.replace(/\$(?=[A-Za-z])/g, () => (tags++ ? "" : "$"));   // one cashtag at most (X refuses more)
  const room = 280 - X_URL_LEN - 1;
  if (head.length > room) head = head.slice(0, room - 1).replace(/\s+\S*$/, "") + "…";
  return `${head}\n${link}`;
}
/* The card as a picture and the project's X account (owner, 30 Nov 2026: "why no picture like this, and why not answer the two
 * mentions, the one who checks and the project", the way larpcheck replies). A long Premium reply shows no link card on X, so
 * the card goes up as an image; the reply starts with @caller @project, which X shows as "Replying to @caller and @project".
 * xsocial.mjs only names the project when its handle is already in the conversation (see there). */
const handleOfUrl = (u) => /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?(?:\?.*)?$/i.exec(String(u || "").trim())?.[1] || (/^@?([A-Za-z0-9_]{1,15})$/.exec(String(u || "").trim())?.[1] ?? null);
async function projectHandleOf(address) {
  const M = await import("./market.mjs").catch(() => null);
  const s = M?.socialsOf ? M.socialsOf(address) : null;
  return handleOfUrl(s?.x || s?.twitter);
}
async function cardPicture(A, r) {
  if (!LONG_X || !r || r.kind !== "coin" || r.score == null) return null;
  const c = await Promise.race([cardFor(getAddress(lc(A))), sleep(30_000).then(() => null)]).catch(() => null);
  return c?.done ? c.png : null;
}
/* ---------- "check again" (owner, 30 Nov 2026) ----------
 * A card on X never changes after it is posted, so a project that fixes things after a 40 needs a new answer that says what
 * moved. "check again" / "recheck" reads the coin and the story afresh (once per coin per 10 minutes; the story only when it
 * is over 30 minutes old, it costs AI), and any answer that follows an earlier check of the same coin says what moved since. */
const AGAIN_RE = /\b(?:again|re-?check|refresh|re-?scan|updated?\s+score|new\s+score)\b/i;
export const wantsFresh = (text) => AGAIN_RE.test(String(text || ""));
const freshAt = new Map();
async function freshen(A) {
  const k = lc(A);
  if (Date.now() - (freshAt.get(k) || 0) < 10 * 60_000) return false;
  freshAt.set(k, Date.now());
  if (freshAt.size > 2000) freshAt.delete(freshAt.keys().next().value);
  const h = memo.get(k);
  if (h && Date.now() - h.at > 60_000) forget(A);
  await import("./story.mjs").then((S) => S.forgetStory?.(A, 30 * 60_000)).catch(() => {});
  return true;
}
const agoText = (ms) => (ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))} min` : ms < 172800e3 ? `${Math.round(ms / 3600e3)} h` : `${Math.round(ms / 864e5)} days`);
/** the coin's last saved check before this one (more than 90 s earlier, so a double mention is not "a change") */
async function checkBefore(A) {
  const rows = await cachedRows().catch(() => []);
  let prev = null;
  for (const x of rows) if (x.kind === "coin" && x.score != null && lc(x.address) === lc(A) && x.at < Date.now() - 90_000) prev = x;
  return prev;
}
/** "Re-checked: TOTAL 40 → 60 since 2 days ago", with the red flags that went away and the new ones, or null */
export function changeBlock(r, prev, fresh = false) {
  if (!prev || r?.score == null) return null;
  const st = r.story?.status === "scored" ? r.story : null;
  const tNow = totalOf(r), tThen = prev.story?.score != null ? Math.round((prev.score + prev.story.score) / 2) : null;
  // a real move, not a point of drift: the total by 3 or more, the story's word, or (no story) the coin by 5 or more
  const moved = tNow != null && tThen != null ? Math.abs(tNow - tThen) >= 3 || (st?.word && prev.story?.word && st.word !== prev.story.word)
    : Math.abs((r.score ?? 0) - (prev.score ?? 0)) >= 5;
  if (!moved && !fresh) return null;
  const since = agoText(Date.now() - prev.at);
  const head = !moved ? `Re-checked: no change since the last check ${since} ago.`
    : tNow != null && tThen != null ? `Re-checked: TOTAL ${tThen} → ${tNow} since the last check ${since} ago (coin ${prev.score} → ${r.score}, story ${prev.story.score} → ${st.score}).`
    : `Re-checked: coin ${prev.score} → ${r.score} since the last check ${since} ago.`;
  // a flag is the same flag when its words match without the numbers ("$0.02 of liquidity" and "$5.3K of liquidity")
  const key = (x) => flagBare(x).toLowerCase().replace(/\$?\d[\d.,]*\s*[kmb%]?/g, "").replace(/[^a-z]+/g, "").slice(0, 32);
  const bad = (xs) => (xs || []).filter((x) => x.tone === "bad" || x.tone === "risky").map((x) => String(x.short || x.text || ""));
  // what is still flagged now: the reasons and the risk findings, so a flag that only changed its label or its numbers stays
  const nowAll = [...bad(r.reasons), ...(r.findings || []).filter((x) => x.kind === "risk").map((x) => String(x.text || ""))].map(key).filter(Boolean);
  const thenAll = bad(prev.reasons).map(key).filter(Boolean);
  const holds = (all, k) => all.some((x) => x.includes(k) || k.includes(x));
  const gone = bad(prev.reasons).filter((x) => key(x) && !holds(nowAll, key(x))).map((x) => firstSentence(flagBare(x), 90)).slice(0, 2);
  const added = bad(r.reasons).filter((x) => key(x) && !holds(thenAll, key(x))).map((x) => firstSentence(flagBare(x), 90)).slice(0, 2);
  return [head, gone.length ? `Gone: ${gone.join("; ")}` : null, added.length ? `New: ${added.join("; ")}` : null].filter(Boolean).join("\n");
}
/** A check request from X → { reply, address?, result?, card?, project? } (the caller posts it within its own caps). */
export async function xCheckReply(req, opts = {}) {
  const out = await xCheckReplyText(req, opts);
  if (!out?.reply || !out.result || !out.address) return out;
  const [card, project, prev] = await Promise.all([cardPicture(out.address, out.result), out.project || projectHandleOf(out.address).catch(() => null), LONG_X ? checkBefore(out.address) : null]);
  const change = LONG_X ? changeBlock(out.result, prev, !!req.fresh) : null;
  let reply = out.reply;
  if (change) { const b = reply.split("\n\n"); b.splice(1, 0, change); reply = b.join("\n\n"); }
  return { ...out, reply, card, project };
}
async function xCheckReplyText(req, { by = null, hints = [] } = {}) {
  let address = req.address || null;
  if (!address && req.ticker) {
    const t = await resolveTicker(req.ticker);
    const tag = /^[A-Za-z][A-Za-z0-9]{0,15}$/.test(req.ticker) ? `$${req.ticker}` : req.ticker;
    // a ticker taken from the post being answered: when no Robinhood Chain coin has it, try the post's own account
    if (t.none && req.author) req = { handle: req.author, fromParent: true, tickerTried: tag };
    else if (t.none) return { reply: `No coin called ${tag} found on Robinhood Chain. ${WAYS_X}` };
    else if (t.many) return { reply: `${t.many} contracts on Robinhood Chain use ${tag}, so Troya won't pick one. Reply "check" with the address you mean.${t.oldest ? `\nOldest: ${SITE}/check/${t.oldest}` : ""}`, many: t.many, address: t.oldest };
    else address = t.address;
  }
  if (!address && (req.handle || req.site)) {
    const res = req.site ? await resolveSite(req.site) : await resolveHandle(req.handle);
    const what = req.site ? "that website" : req.fromParent ? `the account behind that post (@${req.handle})` : "that X account";
    if (res.none) return { reply: req.fromParent
      ? `No Robinhood Chain coin found for that post: it shows no contract${req.tickerTried ? `, no Robinhood Chain coin is called ${req.tickerTried},` : ""} and @${req.handle} shows none either. ${WAYS_X}`
      : `No Robinhood Chain coin found for ${what}: ${res.why}. ${WAYS_X}` };
    if (res.many) return { reply: `${what[0].toUpperCase()}${what.slice(1)} shows ${res.many} Robinhood Chain contracts, so Troya won't pick one. Reply "check" with the address you mean.\n${SITE}/check/${res.list[0]}`, many: res.many };
    if (res.listed) return { reply: `${what[0].toUpperCase()}${what.slice(1)} shows no contract itself, and ${res.listed.length} Robinhood Chain coins of about the same size name it in their listing, so Troya won't pick one. Reply "check" with the address you mean.` };
    const hintLinks = req.site ? [req.site] : [`https://x.com/${req.handle}`];
    if (req.fresh) await freshen(res.address);
    const r = await checkForChat(res.address, { via: "x", by, hints: [...hintLinks, ...hints].slice(0, 4), budgetMs: X_BUDGET_MS, firstWaitMs: WAIT_CHAT_MS });
    if (!complete(r)) return xAnswer(r);
    if (r.score != null) await Promise.race([cardFor(getAddress(lc(r.address || res.address))), sleep(30_000)]).catch(() => {});
    const tok = await (await import("./market.mjs")).getRobinhoodToken(res.address).then((x) => x?.token || x).catch(() => null);
    const xShows = ["bio", "pinned post", "recent posts"].includes(res.where) || (await xShowsCa(r.address, res.viaX || req.handle).catch(() => false));
    return { reply: handleReplyText(r, res, tok, { xShows }), address: r.address, result: r, project: res.viaX || req.handle || null };
  }
  // X has time: a reply a minute or two later is fine, a silent skip is not (28 Nov 2026: $TROYA asked from @AgentSentry
  // right after a restart stayed silent because The Assay took longer than the 40 s chat budget). Up to 150 s here.
  if (req.fresh) await freshen(address);
  const r = await checkForChat(address, { via: "x", by, hints, budgetMs: X_BUDGET_MS, firstWaitMs: WAIT_CHAT_MS });
  // render the card before the reply goes out, so X's crawler finds it ready (a cold render took ~20 s, 27 Nov 2026)
  if (r && r.score != null) await Promise.race([cardFor(getAddress(lc(r.address || address))), sleep(30_000)]).catch(() => {});
  return xAnswer(r, { xShows: complete(r) ? await xShowsCa(r.address || address).catch(() => false) : false });
}
/** What X gets for a finished check: never "not enough read" (no score on a coin = no reply; logged, the next mention reads again). */
export function xAnswer(r, opts = {}) {
  if (!complete(r)) return { reply: null, silent: true, why: r.score == null ? "no score yet (not enough read): stayed silent" : "not every check was read in time (provisional score): stayed silent", address: r.address, result: r };
  return { reply: xReplyText(r, opts), address: r.address, result: r };
}

const tgEsc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Telegram /check: short HTML, the score first, three reasons, the link (its preview is the card). */
export function tgText(r) {
  const link = `${SITE}/check/${r.address}`;
  // a check that did not complete is said as "still reading", never a provisional score
  if (!complete(r)) {
    const missing = (r.parts || []).filter((p) => CORE_PARTS.includes(p.key) && p.status === "not read").map((p) => p.name).join(", ") || "some checks";
    return [`<b>Troya Check</b> · ${r.symbol ? `$${tgEsc(r.symbol)}` : `<code>${short(r.address)}</code>`}`,
      `Still reading this coin: ${tgEsc(missing)} did not finish in time. Send /check again in a minute, or open <a href="${link}">the page</a>, which keeps reading.`,
      "<i>Automated checks, not an audit.</i>"].join("\n");
  }
  const name = r.symbol ? `$${tgEsc(r.symbol)}` : `<code>${short(r.address)}</code>`;
  if (r.kind === "unknown") return `<b>Troya Check</b> · <code>${r.address}</code>\n${tgEsc(r.headline)}`;
  const head = r.score != null ? `<b>${tgEsc(r.label)} · ${r.score}/100</b>` : `<b>${tgEsc(r.label)}</b>`;
  const mark = { good: "·", warn: "!", risky: "!", bad: "✕", grey: "·" };
  const lines = (r.reasons || []).slice(0, 3).map((x) => `${mark[x.tone] || "·"} ${tgEsc(x.text)}`);
  const st = r.story?.status === "scored" ? [`<b>Story: ${tgEsc(r.story.word)} · ${r.story.score}/100</b>`, tgEsc(r.story.headline || "")].filter(Boolean)
    : r.story?.status === "reading" ? ["<i>Story: still reading the website and X. The page shows it when it is done.</i>"] : [];
  return [`<b>Troya Check</b> · ${name}`, `Coin: ${head}`, ...lines, ...st, `<a href="${link}">Full check</a>${r.gatePassed ? ` · <a href="${SITE}/agent#/swap?out=${r.address}">Open in Swap</a> (the Gate runs again before you sign)` : ""}`, "<i>Automated checks, not an audit.</i>"].join("\n");
}

/* ---------- the card: an SVG with the site's own fonts as paths, turned into a PNG by sharp ---------- */
let GL = null;
function faces() { return (GL ||= JSON.parse(readFileSync(join(HERE, "check-assets", "glyphs.json"), "utf8")).faces); }
const r1 = (n) => Math.round(n * 10) / 10;
const glyph = (f, ch) => f.glyphs[ch] || f.glyphs["?"];
function measure(face, s, size, ls = 0) {
  const f = faces()[face], k = size / f.upm, ch = [...String(s)];
  let w = 0;
  ch.forEach((c, i) => { w += glyph(f, c).a * k + (i < ch.length - 1 ? ls + (f.kern[c + ch[i + 1]] || 0) * k : 0); });
  return w;
}
const canDraw = (face, s) => [...String(s)].every((c) => faces()[face].glyphs[c]);
function clipText(face, s, size, maxW, ls = 0) {
  let t = String(s);
  if (measure(face, t, size, ls) <= maxW) return t;
  while (t && measure(face, `${t}…`, size, ls) > maxW) t = [...t].slice(0, -1).join("");
  return `${t.replace(/[\s,.;:]+$/, "")}…`;
}
const fitSize = (face, s, size, maxW, min) => Math.max(min, Math.min(size, (size * maxW) / Math.max(1, measure(face, s, size))));
function textSvg(face, s, x, y, size, fill, { align = "left", ls = 0, opacity = 1 } = {}) {
  const f = faces()[face], k = size / f.upm, ch = [...String(s)];
  const w = measure(face, s, size, ls);
  let pen = align === "center" ? x - w / 2 : align === "right" ? x - w : x;
  const out = [];
  ch.forEach((c, i) => {
    const g = glyph(f, c);
    if (g.d) out.push(`<path transform="translate(${r1(pen)} ${r1(y)}) scale(${k.toFixed(5)})" d="${g.d}"/>`);
    pen += g.a * k + (i < ch.length - 1 ? ls + (f.kern[c + ch[i + 1]] || 0) * k : 0);
  });
  return `<g fill="${fill}"${opacity < 1 ? ` fill-opacity="${opacity}"` : ""}>${out.join("")}</g>`;
}
// two lines at most, broken at spaces, the second cut with an ellipsis
function wrap2(face, s, size, maxW) {
  const words = String(s).split(/\s+/);
  let a = "";
  while (words.length && measure(face, (a ? a + " " : "") + words[0], size) <= maxW) a = (a ? a + " " : "") + words.shift();
  if (!a) return [clipText(face, words.join(" "), size, maxW)];
  return words.length ? [a, clipText(face, words.join(" "), size, maxW)] : [a];
}
const COL = { bg: "#0a0d10", fg: "#f5f9fb", fg2: "#d3dde2", muted: "#8b99a2", faint: "#5d6a72", accent: "#8edff5", good: "#8edff5", warn: "#f0c46e", risky: "#f59a5b", bad: "#ff7d7d", grey: "#9fb0bf" };
let LOGO = undefined;
function logoUri() {
  if (LOGO !== undefined) return LOGO;
  try { LOGO = `data:image/png;base64,${readFileSync(join(HERE, "..", "public", "img", "logo-3d-128.png")).toString("base64")}`; } catch { LOGO = null; }
  return LOGO;
}
function stamp(t) {
  const d = new Date(t || Date.now());
  return `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCFullYear()} · ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/** The card as SVG (1200 × 630). r = a check result, or { address, pending: true } while it runs. */
/* the card with the Story (owner, 29 Nov 2026: "the picture too"): three columns, STORY · COIN · TOTAL, each with its word,
   its score and a bar, the coin above and the sentence below. Troya's own palette and type, not larpcheck's. */
const STORY_TONE_C = { REAL: "good", "MOSTLY REAL": "good", "PARTLY REAL": "warn", UNPROVEN: "warn", HOLLOW: "bad", FAKE: "bad", SCAM: "bad" };
function storyCardSvg(r) {
  const W = 1200, H = 630, A = r.address, st = r.story, total = totalOf(r);
  const tone = (t) => COL[t] || COL.grey;
  const sc = tone(STORY_TONE_C[st.word] || "grey"), cc = tone(r.tone || "grey"), tc = tone(total >= 75 ? "good" : total >= 50 ? "warn" : total >= 25 ? "risky" : "bad");
  const o = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  o.push(`<defs><radialGradient id="g1" cx="170" cy="60" r="760" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#5fd3ef" stop-opacity=".18"/><stop offset=".45" stop-color="#5fd3ef" stop-opacity=".05"/><stop offset="1" stop-color="#5fd3ef" stop-opacity="0"/></radialGradient>`
    + `<radialGradient id="g2" cx="1010" cy="330" r="380" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${tc}" stop-opacity=".16"/><stop offset="1" stop-color="${tc}" stop-opacity="0"/></radialGradient>`
    + `<linearGradient id="bar" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${COL.bad}"/><stop offset=".3" stop-color="${COL.risky}"/><stop offset=".55" stop-color="${COL.warn}"/><stop offset="1" stop-color="${COL.good}"/></linearGradient>`
    + `<linearGradient id="tg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".6" stop-color="${tc}"/><stop offset="1" stop-color="${tc}"/></linearGradient></defs>`);
  o.push(`<rect width="${W}" height="${H}" fill="${COL.bg}"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>`);
  for (let y = 0; y < H; y += 7) o.push(`<rect x="0" y="${y}" width="${W}" height="1" fill="#ffffff" fill-opacity=".014"/>`);
  o.push(`<rect x="16.75" y="16.75" width="${W - 33.5}" height="${H - 33.5}" rx="28" fill="none" stroke="#ffffff" stroke-opacity=".08" stroke-width="1.5"/>`);
  const logo = logoUri();
  if (logo) o.push(`<image x="60" y="44" width="52" height="52" href="${logo}"/>`);
  const hx = logo ? 126 : 64;
  o.push(textSvg("mono500", "TROYA CHECK", hx, 79, 18, COL.accent, { ls: 4 }));
  o.push(textSvg("mono500", `checked ${stamp(r.checkedAt)}`, W - 64, 78, 15, COL.muted, { align: "right" }));
  // the coin
  const L = 64;
  const sym = r.symbol && canDraw("sans600", `$${r.symbol}`) ? `$${r.symbol}` : short(A);
  const hs = fitSize("sans600", sym, 56, 560, 34);
  o.push(textSvg("sans600", clipText("sans600", sym, hs, 560), L, 168, hs, COL.fg, { ls: -1 }));
  const k = r.coin || {};
  const meta = [short(A), k.mcapUsd != null ? `MC $${compact(k.mcapUsd)}` : null, k.liquidityUsd != null ? `liq $${compact(k.liquidityUsd)}` : null].filter(Boolean).join("  ·  ");
  o.push(textSvg("mono500", meta, L, 204, 17, COL.muted));
  // three columns
  const top = 244, colH = 196;
  const cols = [{ x: L, w: 372, label: "STORY", word: st.word, v: st.score, c: sc, sub: st.core ? `core: ${st.core}` : "" },
    { x: L + 396, w: 372, label: "COIN", word: String(r.label || "").toUpperCase(), v: r.score, c: cc, sub: (r.reasons || [])[0]?.short || "" }];
  for (const c of cols) {
    o.push(`<rect x="${c.x}" y="${top}" width="${c.w}" height="${colH}" rx="18" fill="#ffffff" fill-opacity=".03" stroke="#ffffff" stroke-opacity=".08"/>`);
    o.push(textSvg("mono500", c.label, c.x + 22, top + 36, 15, COL.muted, { ls: 3 }));
    o.push(textSvg("mono500", `${c.v}/100`, c.x + c.w - 22, top + 36, 18, COL.fg2, { align: "right" }));
    o.push(`<rect x="${c.x + 22}" y="${top + 54}" width="6" height="38" rx="3" fill="${c.c}"/>`);
    const ws = fitSize("sans700", c.word, 40, c.w - 64, 22);
    if (canDraw("sans700", c.word)) o.push(textSvg("sans700", c.word, c.x + 40, top + 88, ws, c.c, { ls: 0.5 }));
    const bx = c.x + 22, bw = c.w - 44, by = top + 116;
    o.push(`<rect x="${bx}" y="${by}" width="${bw}" height="8" rx="4" fill="url(#bar)" fill-opacity=".85"/>`);
    o.push(`<rect x="${r1(bx + (bw * Math.max(0, Math.min(100, c.v))) / 100 - 2.5)}" y="${by - 6}" width="5" height="20" rx="2.5" fill="#ffffff"/>`);
    const subTxt = String(c.sub || "").replace(/[^ -~ -ÿ·–—…→’‘“”×−•]/g, "");
    if (subTxt) wrap2("sans500", subTxt, 17, c.w - 44).forEach((ln, i) => o.push(textSvg("sans500", ln, c.x + 22, top + 156 + i * 22, 17, COL.fg2)));
  }
  // total
  const tx = L + 792, tw = W - 64 - tx;
  o.push(`<rect x="${tx}" y="${top}" width="${tw}" height="${colH}" rx="18" fill="${tc}" fill-opacity=".06" stroke="${tc}" stroke-opacity=".35"/>`);
  o.push(textSvg("mono500", "TOTAL", tx + 22, top + 36, 15, COL.muted, { ls: 3 }));
  o.push(textSvg("sans700", String(total), tx + 22, top + 140, 104, "url(#tg)", { ls: -3 }));
  o.push(textSvg("mono500", "/100", tx + 22 + measure("sans700", String(total), 104, -3) + 8, top + 140, 20, COL.muted));
  o.push(textSvg("mono500", "story and coin, 50/50", tx + 22, top + 176, 14, COL.faint));
  // the sentence
  const line = String(st.headline || r.headline || "").replace(/[^ -~ -ÿ·–—…→’‘“”×−•]/g, "");
  wrap2("sans500", line, 25, W - 128).forEach((ln, i) => o.push(textSvg("sans500", ln, L, 494 + i * 33, 25, i ? COL.fg2 : COL.fg)));
  o.push(textSvg("sans400", "Automated checks, not an audit.", L, 590, 17, COL.faint));
  o.push(textSvg("mono500", "troya.codes", W - 64, 590, 20, COL.accent, { align: "right", ls: 1 }));
  o.push("</svg>");
  return o.join("");
}
export function cardSvg(r) {
  if (!r.pending && r.kind === "coin" && r.score != null && r.story?.status === "scored") return storyCardSvg(r);
  const W = 1200, H = 630, A = r.address;
  const tone = r.pending ? "grey" : r.tone || "grey", tc = COL[tone] || COL.grey;
  const o = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  o.push(`<defs><radialGradient id="g1" cx="170" cy="60" r="760" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#5fd3ef" stop-opacity=".18"/><stop offset=".45" stop-color="#5fd3ef" stop-opacity=".05"/><stop offset="1" stop-color="#5fd3ef" stop-opacity="0"/></radialGradient>`
    + `<radialGradient id="g2" cx="960" cy="290" r="420" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${tc}" stop-opacity=".16"/><stop offset="1" stop-color="${tc}" stop-opacity="0"/></radialGradient>`
    + `<linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".55" stop-color="${tc}"/><stop offset="1" stop-color="${tc}"/></linearGradient></defs>`);
  o.push(`<rect width="${W}" height="${H}" fill="${COL.bg}"/><rect width="${W}" height="${H}" fill="url(#g1)"/><rect width="${W}" height="${H}" fill="url(#g2)"/>`);
  for (let y = 0; y < H; y += 7) o.push(`<rect x="0" y="${y}" width="${W}" height="1" fill="#ffffff" fill-opacity=".014"/>`);
  o.push(`<rect x="16.75" y="16.75" width="${W - 33.5}" height="${H - 33.5}" rx="28" fill="none" stroke="#ffffff" stroke-opacity=".08" stroke-width="1.5"/>`);
  // header: the mark, TROYA CHECK, the time of the check
  const logo = logoUri();
  if (logo) o.push(`<image x="60" y="48" width="56" height="56" href="${logo}"/>`);
  const hx = logo ? 132 : 64;
  o.push(textSvg("mono500", "TROYA CHECK", hx, 85, 19, COL.accent, { ls: 4.2 }));
  o.push(textSvg("mono500", r.pending ? "checking now" : `checked ${stamp(r.checkedAt)}`, W - 64, 84, 16, COL.muted, { align: "right" }));
  // the coin
  const L = 64, maxW = 640;
  const sym = r.symbol && canDraw("sans600", `$${r.symbol}`) ? `$${r.symbol}` : short(A);
  const hs = fitSize("sans600", sym, 72, maxW, 40);
  o.push(textSvg("sans600", clipText("sans600", sym, hs, maxW), L, 214, hs, COL.fg, { ls: -1 }));
  o.push(textSvg("mono500", short(A), L, 254, 20, COL.muted));
  if (r.name && r.name !== r.symbol && canDraw("sans500", r.name)) o.push(textSvg("sans500", clipText("sans500", r.name, 20, maxW - 170), L + 168, 254, 20, COL.faint));
  // the three reasons, one line each (two when long)
  const reasons = r.pending ? [{ tone: "grey", text: "Troya Gate, Ring Radar, the dev side, The Assay and Heel are reading it now." }] : (r.reasons || []).slice(0, 3);
  let y = 322;
  for (const x of reasons) {
    const c = COL[x.tone] || COL.grey;
    const txt = String(x.short || x.text || "").replace(/[^ -~ -ÿ·–—…→’‘“”×−•]/g, "");
    const lines = wrap2("sans500", txt, 25, maxW - 36);
    o.push(`<circle cx="${L + 9}" cy="${y - 9}" r="6.5" fill="${c}" fill-opacity=".9"/>`);
    lines.forEach((ln, i) => o.push(textSvg("sans500", ln, L + 32, y + i * 33, 25, i ? COL.fg2 : COL.fg)));
    y += lines.length * 33 + 24;
  }
  // the score ring
  const cx = 960, cy = 282, R = 150;
  o.push(`<circle cx="${cx}" cy="${cy}" r="${R}" fill="#ffffff" fill-opacity=".025" stroke="#ffffff" stroke-opacity=".09" stroke-width="16"/>`);
  if (r.score != null) {
    const C = 2 * Math.PI * R, f = Math.max(0.004, r.score / 100);
    o.push(`<circle cx="${cx}" cy="${cy}" r="${R}" fill="none" stroke="${tc}" stroke-width="16" stroke-linecap="round" stroke-dasharray="${r1(C * f)} ${r1(C)}" transform="rotate(-90 ${cx} ${cy})"/>`);
    const big = String(r.score);
    o.push(textSvg("sans700", big, cx, cy + 46, 138, "url(#sg)", { align: "center", ls: -4 }));
    o.push(textSvg("mono500", "/ 100", cx, cy + 92, 20, COL.muted, { align: "center", ls: 2 }));
  } else {
    const word = r.pending ? "Checking" : r.kind === "stock" ? "Stock" : r.kind === "major" ? "Major" : r.kind === "unknown" ? "No token" : "Not read";
    o.push(textSvg("sans600", word, cx, cy + 18, fitSize("sans600", word, 52, 230, 30), COL.fg2, { align: "center" }));
    o.push(textSvg("mono500", r.pending ? "a few seconds" : "not scored", cx, cy + 62, 18, COL.muted, { align: "center", ls: 1 }));
  }
  // the label pill
  const label = (r.pending ? "Checking" : r.label || "").toUpperCase();
  const ps = fitSize("sans700", label, 20, 300, 13), pw = measure("sans700", label, ps, 2) + 44;
  o.push(`<rect x="${r1(cx - pw / 2)}" y="${cy + R + 30}" width="${r1(pw)}" height="44" rx="22" fill="${tc}" fill-opacity=".12" stroke="${tc}" stroke-opacity=".55" stroke-width="1.4"/>`);
  o.push(textSvg("sans700", label, cx, cy + R + 59, ps, tc, { align: "center", ls: 2 }));
  // the Story score under the coin's label (29 Nov 2026): is the project what it says it is
  if (!r.pending && r.story?.status === "scored") {
    const st = `STORY · ${r.story.word} ${r.story.score}`;
    const sc = COL[{ REAL: "good", "MOSTLY REAL": "good", "PARTLY REAL": "warn", UNPROVEN: "warn" }[r.story.word] || "bad"] || COL.grey;
    if (canDraw("mono500", st)) o.push(textSvg("mono500", st, cx, cy + R + 106, fitSize("mono500", st, 19, 330, 13), sc, { align: "center", ls: 2 }));
  }
  // footer
  o.push(textSvg("sans400", "Automated checks, not an audit.", L, 588, 18, COL.faint));
  o.push(textSvg("mono500", "troya.codes", W - 64, 588, 20, COL.accent, { align: "right", ls: 1 }));
  o.push("</svg>");
  return o.join("");
}

let sharpLib;                                   // undefined: not tried · null: could not load (the card answers with og.png)
async function getSharp() {
  if (sharpLib !== undefined) return sharpLib;
  try { sharpLib = (await import("sharp")).default; sharpLib.cache(false); sharpLib.concurrency(1); }   // one libvips thread: each extra thread kept its own malloc arena (7 Dec 2026, ~400 MB of native memory)
  catch (e) { console.warn("[check] sharp could not load, cards fall back to og.png:", e.message); sharpLib = null; }
  return sharpLib;
}
export async function cardPng(r) {
  const sharp = await getSharp();
  if (!sharp) throw new Error("sharp unavailable");
  return sharp(Buffer.from(cardSvg(r))).png({ compressionLevel: 8 }).toBuffer();
}
const cards = new Map();                        // address → { key, at, png }
async function cardFor(A) {
  const run = webRun(A), t0 = Date.now();
  while (!run.done && !settled(run.res) && Date.now() - t0 < CARD_WAIT_MS) await sleep(300);
  const r0 = settled(run.res) || (run.done && usable(run.res)) ? run.res : null;
  const r = r0 && r0.kind === "coin" ? { ...r0, story: await storyFor(A, r0).catch(() => null) } : r0;
  const key = r ? `${r.checkedAt}:${r.story?.status === "scored" ? `${r.story.word}${r.story.score}` : ""}` : "pending";
  const hit = cards.get(lc(A));
  if (hit && hit.key === key && Date.now() - hit.at < TTL) return { png: hit.png, done: !!r };
  const png = await cardPng(r || { address: A, pending: true });
  if (r) { cards.set(lc(A), { key, at: Date.now(), png }); if (cards.size > 300) cards.delete(cards.keys().next().value); }
  return { png, done: !!r };
}

/* ---------- the page: public/check.html with this coin's link preview ---------- */
const titleOf = (r, A) => {
  const name = r?.symbol ? `$${r.symbol}` : short(A);
  if (!r) return `${name} · Troya Check`;
  if (r.score != null) return `${name}: ${r.score}/100, ${r.label} · Troya Check`;
  return `${name}: ${r.label} · Troya Check`;
};
const descOf = (r) => (r ? `${(r.reasons || []).map((x) => noDot(x.short || x.text)).join(". ")}. Automated checks, not an audit.` : "Troya Gate, Ring Radar, the dev side, The Assay and Heel are reading this coin now. Automated checks, not an audit.").slice(0, 300);
/* ---------- Kleos (Xivor70, 30 Nov 2026): the checks can be found ----------
 * Coin pages were all noindex and the sitemap named none of them, so no check Troya made could show in a search or in an AI
 * assistant that searches the web. Now a coin page with a finished check is indexable and /sitemap-checks.xml lists every coin
 * Troya has checked. A page still reading stays noindex, and /t/<coin> (the share page, canonical to itself) stays noindex.
 * Search engines and AI crawlers are served the last finished check and never start a new one: a new check reads the chain
 * and asks the Story judges (paid AI), and a crawler walking the sitemap must not start hundreds. The link-preview bots of X
 * and Telegram are not in this list, so a fresh link still gets a fresh card. */
export const SEARCH_BOT = /googlebot|google-inspectiontool|googleother|bingbot|bingpreview|duckduckbot|yandex|baiduspider|applebot|petalbot|seznambot|qwantify|gptbot|oai-searchbot|chatgpt-user|claudebot|claude-searchbot|claude-user|anthropic-ai|perplexitybot|perplexity-user|ccbot|amazonbot|bytespider|meta-externalagent|ahrefsbot|semrushbot|mj12bot|dotbot|dataforseobot/i;
/** every coin Troya has checked, newest check first (at most 5,000), as a sitemap */
export async function sitemapXml() {
  const list = [...latestChecks(await cachedRows().catch(() => [])).values()].filter((x) => isAddress(String(x.address || ""))).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 5000);
  const urls = list.map((x) => `<url><loc>${SITE}/check/${getAddress(lc(x.address))}</loc>${x.at ? `<lastmod>${new Date(x.at).toISOString()}</lastmod>` : ""}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}
/** html = public/check.html; address = the coin. Replaces the dashboard's meta block and fills the first answer. */
const themisLine = (t) => t?.status === "shown" ? `<br>The team's reply (signed by the coin's ${esc(t.by)}, not checked by Troya): on "${esc(t.finding)}": ${esc(t.text)}`
  : t?.status === "hidden" ? `<br>A reply from the team was hidden by Troya: ${esc(t.reason)}` : "";
export async function renderPage(html, address, { crawler = false } = {}) {
  const A = getAddress(String(address).toLowerCase());
  // only a settled answer goes into the page; otherwise the page opens in its "reading" state and check.js polls
  let r0 = null;
  if (crawler) { const hit = cached(A); r0 = settled(hit) || usable(hit) ? hit : null; }
  else {
    kickStory(A);
    const run = webRun(A), t0 = Date.now();
    while (!run.done && !settled(run.res) && Date.now() - t0 < PAGE_WAIT_MS) await sleep(250);
    r0 = settled(run.res) || (run.done && usable(run.res)) ? run.res : null;
  }
  const r = r0 && r0.kind === "coin" ? { ...r0, story: await storyFor(A, r0).catch(() => null) } : r0;
  const v = r ? Math.floor((r.checkedAt || 0) / 60_000).toString(36) + (r.story?.status === "scored" ? `s${r.story.score}` : "") : "p";
  // no finished check in memory: the latest saved one (for the page text, and for a crawler also the title)
  const last = r ? null : latestChecks(await cachedRows().catch(() => [])).get(lc(A)) || null;
  const shown = r || (crawler ? last : null);
  const url = `${SITE}/check/${A}`, img = `${SITE}/api/check/${A}/card.png?v=${v}`, title = titleOf(shown, A), desc = descOf(shown);
  const indexable = (r && r.kind === "coin" && r.score != null) || (!!last && last.score != null);
  const meta = `<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="${indexable ? "index, follow, max-image-preview:large" : "noindex, follow"}">
<link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Troya Agent">
<meta property="og:url" content="${esc(url)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(r ? `Troya Check card: ${title}` : `Troya Check for ${short(A)}`)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@Troyaagent">
<meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(img)}">`;
  // the first answer for the script (no second request) and for readers without JavaScript; never executed (type json)
  const data = JSON.stringify({ address: A, result: r ? publicResult(await enrich(r)) : null }).replace(/</g, "\\u003c");
  // no finished check yet: the latest saved one goes into the HTML, marked as such (holder review, 27 Nov 2026: readers
  // without JavaScript saw "Checking…" only)
  const storyLine = (r?.story?.status === "scored" && r.story.headline ? `<br>Story: ${esc(r.story.word)} ${r.story.score}/100. ${esc(r.story.headline)}` : "") + themisLine(themisOf(A));
  const noscript = r ? `<p class="ck-ssr"><b>${esc(title)}</b>${r.checkedAt ? ` (checked ${esc(new Date(r.checkedAt).toISOString().slice(0, 16).replace("T", " "))} UTC)` : ""}${storyLine}<br>${(r.reasons || []).map((x) => esc(x.text)).join("<br>")}</p>`
    : last ? `<p class="ck-ssr"><b>${esc(`${last.symbol ? `$${last.symbol}` : short(A)}: ${last.label}, ${last.score}/100`)}</b> (last check ${esc(new Date(last.at).toISOString().slice(0, 16).replace("T", " "))} UTC${crawler ? "" : "; a new one is running"})<br>${(last.reasons || []).map((x) => esc(x.text)).join("<br>")}${themisLine(themisOf(A))}</p>`
    : `<p class="ck-ssr">Checking ${esc(A)}…</p>`;
  return { html: html.replace(/<!--meta-->[\s\S]*?<!--\/meta-->/, meta).replace("<!--check-data-->", `<script type="application/json" id="check-data">${data}</script>`).replace("<!--check-ssr-->", noscript), pending: !r };
}

/* ---------- routes ---------- */
// per IP, for the page and the card (a crawler reads each once; this only stops a script walking random addresses)
const hits = new Map();
export function pageLimited(ip, n = 60) {
  const now = Date.now();
  let b = hits.get(ip);
  if (!b || now - b.t > 60_000) { b = { t: now, n: 0 }; hits.set(ip, b); }
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.t > 60_000) hits.delete(k);
  return ++b.n > n;
}

export async function register(r, ctx) {
  store = ctx.store;
  import("./story.mjs").then((S) => S.initStory(ctx.store)).catch(() => {});
  if (process.env.CHECK_GRADE !== "0") setInterval(() => gradeTick().catch(() => {}), 5 * 60_000).unref?.();
  r.get("/api/check", async () => dashboard(), { weight: 1, perMin: 60 });
  // before /api/check/:address, which would also match these paths
  r.get("/api/check/board", async ({ query }) => boardView({ sort: ["volume", "mcap", "change", "liquidity", "newest", "txns", "holders"].includes(query.sort) ? query.sort : "volume",
    dir: query.dir === "asc" ? "asc" : "desc", launchpad: /^[a-z0-9-]{1,20}$/.test(query.launchpad || "") ? query.launchpad : "all" }), { weight: 1, perMin: 40 });
  // the paste box: a $TICKER → its contract, or "N contracts share it" (with the oldest), or none
  r.get("/api/check/resolve", async ({ query }) => {
    const raw = String(query.q || "").trim();
    // "@account" or an x.com link: the coin the account shows in its own bio or pinned post
    const hd = /^@([A-Za-z0-9_]{1,15})$/.exec(raw)?.[1] || /^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?$/i.exec(raw)?.[1];
    if (hd) { const res = await resolveHandle(hd); return { handle: hd, address: res.address || null, where: res.where || null, many: res.many || 0, list: res.list || null, listed: res.listed || null, none: !!res.none, why: res.why || null }; }
    if (siteOf(raw)) { const res = await resolveSite(raw); return { site: res.site || null, address: res.address || null, where: res.where || null, viaX: res.viaX || null, many: res.many || 0, list: res.list || null, listed: res.listed || null, none: !!res.none, why: res.why || null }; }
    const q = raw.replace(/^\$/, "");
    if (/^0x[0-9a-fA-F]{40}$/.test(q)) return { address: getAddress(q.toLowerCase()) };
    if (!/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(q)) throw new HttpError(400, "Paste a contract address, a ticker like $TROYA, an X account like @Troyaagent or a website.");
    return resolveTicker(q);
  }, { weight: 1, perMin: 30 });
  r.get("/api/check/record", async () => recordOf(store ? await store.readJson(FILE, []) : []), { weight: 1, perMin: 60 });
  // polled every 4 s by the page while a coin is being read, so the limit leaves room for a minute of polling and a few coins
  loadDisputes(); setInterval(loadDisputes, 60_000).unref?.();
  r.get("/api/check/:address", async ({ params }) => webAnswer(params.address), { weight: 1, perMin: 40 });
  // F90 Mentes (V11, from UBIK's "Copy for AI"): the finished check as plain text to paste into any AI assistant. The same
  // full reply Troya writes on X, from the cached answer only (it never starts a check); null while the coin is still read
  r.get("/api/check/:address/text", async ({ params }) => {
    if (!isAddress(String(params.address || ""))) throw new HttpError(400, "Paste a token address on Robinhood Chain (0x + 40 hex characters).");
    const A = getAddress(lc(params.address));
    const hit = cached(A);
    const r0 = settled(hit) || usable(hit) ? hit : null;
    if (!r0 || r0.kind !== "coin" || r0.score == null) return { text: null, pending: true };
    const r = { ...r0, story: await storyFor(A, r0).catch(() => null) };
    const t = themisOf(A);
    const said = t?.status === "shown" ? `\n\nThe team's reply (signed by the coin's ${t.by}, not checked by Troya, the score does not move because of it): on "${t.finding}": ${t.text} Evidence: ${t.evidenceUrl}` : "";
    return { text: `${xRichText(r)}${said}\n\n(Troya Check, read ${new Date(r.checkedAt || Date.now()).toISOString().slice(0, 16).replace("T", " ")} UTC. Automated checks, not an audit.)`, pending: false };
  }, { weight: 1, perMin: 30 });
  r.get("/api/check/:address/card.png", async ({ params, req, res }) => {
    if (!isAddress(String(params.address || ""))) throw new HttpError(400, "That is not a token address.");
    try {
      const c = await cardFor(getAddress(lc(params.address)));
      res.writeHead(200, { "content-type": "image/png", "content-length": c.png.length, "cache-control": `public, max-age=${c.done ? 600 : 30}`, "x-content-type-options": "nosniff" });
      res.end(req.method === "HEAD" ? undefined : c.png);
    } catch (e) {
      console.warn("[check] card", params.address, e?.message);
      res.writeHead(302, { location: `${SITE}/og.png?v=2`, "cache-control": "no-store" }).end();
    }
  }, { weight: 1, perMin: 60 });
}

export const _test = { saveRow, gradeTick, cardSvg, measure, wrap2, titleOf, descOf, tagOf, memo, setStore: (s) => { store = s; } };
