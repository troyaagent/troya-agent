// API router. Every module in MODULES exports `register(r, ctx)` and adds routes with r.get / r.post / r.del.
// Routes are served under /api/* and mirrored under /agent/api/* (the public REST base).
import { initStore } from "./store.mjs";
import { interactive } from "./kyber.mjs";
import { AsyncLocalStorage } from "node:async_hooks";

// Set while an API call is being served: robinhood.mjs reads it to put a person's RPC reads ahead of background scans on
// the rate-limited official Robinhood Chain RPC (its broker's user lane).
export const requestLane = new AsyncLocalStorage();

const MODULES = [
  "./market.mjs",      // Robinhood Chain board (GeckoTerminal + Pons), tokenized stocks, Hyperliquid markets, brief, signals
  "./hl.mjs",          // Hyperliquid info proxy + exchange signing helpers
  "./robinhood.mjs",   // Robinhood Chain RPC relay, Pons + Uniswap swaps, Troya Gate, Pons launch, LI.FI bridge
  "./auth.mjs",        // wallet sign-in (nonce + signature → session cookie)
  "./policy.mjs",      // policy.json limits, per-user limits, pause + kill switch
  "./journal.mjs",     // audit journal (every action + rationale)
  "./agentwallet.mjs", // optional custodial Agent Wallet (encrypted at rest)
  "./watches.mjs",     // playbooks: server watches checked every 20 s
  "./tools.mjs",       // tool registry shared by the assistant, MCP and REST
  "./assistant.mjs",   // chat assistant (intent engine + optional LLM)
  "./apitokens.mjs",   // API tokens for MCP / REST execution
  "./inbox.mjs",       // inbox, notifications, proposals, settings, memory
  "./sentry.mjs",      // Troya Sentry: every new Pons launch through the Gate → Telegram channel + daily recap
  "./buybot.mjs",      // buy tracker: every $TROYA buy (Pons curve + Uniswap v4 ETH pools) → the Telegram group
  "./badge.mjs",       // Phase 4: live Troya Gate badge (SVG + JSON) for Pons devs to embed
  "./holders.mjs",     // Phase 3: $TROYA holder perks (more messages, more playbooks, Sentry DMs)
  "./brief.mjs",       // Phase 6: daily AI brief + smart alerts (Telegram DM and the web)
  "./autopilot.mjs",   // Phase 7: Sentry Autopilot (practice mode with play money; live through the Agent Wallet)
  "./onboard.mjs",     // Phase 8: 60-second start (setup status) · Phase 9: leaderboard + copy rules
  "./proof.mjs",       // proof for checkers: the test wallet's Hyperliquid fills as JSON
  "./record.mjs",      // F13: the Oracle's ledger, every Sentry call graded in public
  "./oracle.mjs",      // F21: the chart oracle, a chart note per coin every 6 hours, graded 24 hours later
  "./assay.mjs",       // F14: The Assay, dev, holders, bundles, clusters, wash trades and funders of a coin
  "./stocks.mjs",      // F17: Stock desk, multipliers, dividends and splits, Morpho loans against stock tokens
  "./liquidity.mjs",   // F18: Liquidity desk, Uniswap v3 ranges from volatility, positions, fees
  "./flywheel.mjs",    // F19: $TROYA flywheel, creator fees into buyback, burn and locked liquidity, read from the chain
  "./xsocial.mjs",     // F20: Sign in with X, Troya answering on X (draft first), one daily X budget
  "./votes.mjs",       // F20: the Troya Holder Pass (soulbound NFT) and pass votes signed with EIP-712
  "./agents.mjs",      // F20: agent factory, named agents built from playbooks, each with a public page
  "./flywheel-auto.mjs", // F19+: the flywheel run by the server with the creator key (admin opt-in, rails in the module)
  "./gas.mjs",         // Troya pays gas: the weekly drip for holders and Agent Wallet gas refunds, from a sponsor wallet
  "./gateapi.mjs",     // F23: Gate for every agent, a fresh signed Gate check as an API, paid per check in USDG
  "./ringradar.mjs",   // V7 F31 Ring Radar: Pons launch forensics (snipe-tax exemptions, bundle buys, reused bundlers, decoys)
  "./watchfire.mjs",   // V8 F39 Watchfire: keeps watching coins after launch (gathering, whale exits, sell velocity, herds)
  "./tribute.mjs",     // V8 F40 Tribute: is a coin's revenue, rewards or market cap real (creator-paid income, unbacked market cap, scripted volume)
  "./allies.mjs",      // V8 F45 Allies: an agent wallet's record (ERC-8004 identity + reputation, registry, Seal, Arena, launches + Gate)
  "./mcp.mjs",         // V8 F45 Skills: remote MCP endpoint (POST /api/mcp, also /mcp), read-only tools from the registry
  "./treasury.mjs",    // V8 F46 Treasury: holder tiers, Watchfire pins, Gate checks a day by tier
  "./champions.mjs",   // V8 F43 Champions: follow a proven Arena trader into your own capped Agent Wallet
  "./callouts.mjs",    // V8 F41 War Table: callouts stamped at the price of the moment, graded at 24 h; X posts that mention a coin
  "./herald.mjs",      // V8 F42 Herald: referral links, the weekly Arena Cup and the contributor board (share cards are drawn in the browser)
  "./payouts.mjs",     // V8 F42: Herald payouts, weekly and automatic (Cup prizes + referral rewards, capped)
  "./prizes.mjs",      // weekly prize pool (22 Nov 2026): 0.1% of $TROYA volume to the 10 most active traders, paid Mondays after Herald
  "./stats.mjs",       // public usage numbers (community request 21 Nov): GET /api/stats, page /stats
  "./xtracker.mjs",    // V8 F41 X Tracker: tracked X accounts ride on the filtered stream; a posted contract gets the Gate and a ping
  "./antround.mjs",    // Arena: Anthropic Round, the five AI traders on xyz:ANT (paper; live with ANT_ROUND_LIVE=1)
  "./trident.mjs",     // V10 F58 Trident: Troya Firewall, allow / warn / block for any transaction or signature request, signed
  "./pharos.mjs",  // V10 F61 Pharos: Storm Watch, Robinhood Chain's core contracts on Ethereum, multisigs, timelocks, LI.FI contracts and chain health every 12 min, change log (alerts off unless PHAROS_ALERTS=1)
  "./scylla.mjs",  // V10 F59 Scylla: Safe Crossing, every bridge route in/out of Robinhood Chain scored 0-100 from sourced facts, red lines, Gate on arrival, signed crossing receipt
  "./voyage.mjs",  // V10 F65 Voyage: one sentence → a signed plan (Atlas venues, Gate, LI.FI crossings, costs, risks) and a promised-vs-got log; never signs or sends
  "./argus.mjs",   // V10 F69 Argus: Sentinel Network, watches and flags with on-chain evidence, checked by Troya's own reads (reputation only, no prize pool)
  "./bow.mjs",     // V10 F62 Bow: Agent Passport, stamps with proof (ERC-8004, graded calls, paid jobs, Seal, launches, farm-like reviewers, endpoint health), signed
  "./phaeacians.mjs", // V10 F66 Phaeacians: Evaluator Desk, precheck + collusion check before a job is funded, signed completion records; never holds money
  "./styx.mjs",        // V9 F55 Styx Promise: a paid Gate check that passed a coin which then went to zero within 7 days is refunded as Gate credit
  "./warroom.mjs",     // V9 F52 War Room + F53 Myrmidons: calls, challenges and rug reports graded in public (no stakes)
  "./heelhunt.mjs",    // V9 F50 Heel Hunt: talk the Vault Keeper AI into sending the prize (opens only when the team sets it open)
  "./safeprop.mjs",
  "./exitpromise.mjs", // Exit Promise pilot: a coin the Gate passed that cannot be sold within 7 days → refund up to $10, proposed to the Safe   // the server proposer for the team Safe: registered once by an owner's signature, proposes only
  "./herotrend.mjs",   // homepage hero word + Trade pill: the most traded company on trade.xyz, once per UTC day (owner, 28 Nov 2026)
  "./checkwatch.mjs",  // holder review idea E: Check Watch, a coin re-checked when its fee recipient, tax, code, owner or liquidity changes; /follow alerts
  "./fates.mjs",       // V9 F52 Two Fates (part 1): passed vs blocked launches graded on the same clock, GET /api/fates
  "./mentor.mjs",      // V10 F70 Mentor: weekly Blocked-and-why report from Two Fates, GET /api/mentor (drafts only, never posts; MENTOR_DRAFTS=1 DMs the owner Mondays)
  "./nekyia.mjs",      // V10 F67 Nekyia: a wallet's trades replayed as the paths not taken (held, sold at the top, followed the Gate)
  "./tiresias.mjs",    // V10 F68 Tiresias: what the chain showed before past pumps and dumps, nearest analogs + base rates
  "./patroclus.mjs",   // V9 F54 Patroclus: the Heel card as an embeddable SVG image (GET /api/heelcard/:address.svg) and its embed kit
  "./lotus.mjs",       // V11 F86 Lotus: Morpho vault yields on Robinhood Chain with plain flags (/api/lotus)
  "./scar.mjs",        // V11 F72 Scar: look-alike addresses and zero-value transfers from strangers, and a destination check (/api/scar/:wallet?to=)
  "./suitors.mjs",     // V11 F71 Suitors: every live approval and Permit2 allowance of a wallet, judged (/api/suitors/:wallet)
  "./laertes.mjs",     // V11 F80 Laertes: orders that wait for your price (limit, take profit, stop loss, trailing, bracket) (/api/laertes)
  "./loom.mjs",        // V11 F79 Loom: scheduled buys from your own wallet, the Gate run again before each one (/api/loom)
  "./eurycleia.mjs",   // V11 F83 Eurycleia: lifetime profit and loss of a wallet, Robinhood Chain lots + Hyperliquid (/api/eurycleia/:wallet)
  "./halitherses.mjs", // V11 F88 Halitherses: Troya Check graded against its own 24-hour results, in public (/api/proof/accuracy)
  "./themis.mjs",      // V11 F99 Themis (idea: Xivor70): one signed reply per coin from its Pons deployer or fee wallet (/api/themis)
  "./medon.mjs",       // V11 F100 Medon (idea: lynx_evo): follow a coin's dev wallet in Telegram (/dev), and /api/medon/:wallet
  "./devradar.mjs",    // Dev Radar (owner idea, 7 Dec 2026): every Pons dev grouped by its funding wallet, report cards, and predictions graded in public (/api/devradar)
  "./alcinous.mjs",    // V11 F96 Alcinous (idea: TSUdefi): screen an airdrop list; the send goes from the holder's wallet through Permit2
  "./demodocus.mjs",   // V11 F95 Demodocus: Troya Today, one daily edition of Robinhood Chain written from data (/api/today)
  "./routerkeeper.mjs", // TroyaFeeRouter keeper: one poke() an hour from the gas sponsor so the router has its price reads (/api/fee-router)
  "./agora.mjs",       // V11 F94 Agora: holders choose what ships next, one signed vote per wallet per week, weighted by $TROYA held (/api/agora)
  "./cattle.mjs",      // V11 F77 Cattle of the Sun: rules vaults on chain (principal, loss breaker, price guard), factory 0xd7BC…6ECA (/api/cattle)
  "./xenia.mjs",       // V11 F75 Xenia (Agora round 1): the Agent Wallet trades the owner's own Safe through a module, inside limits the Safe wrote on chain (/api/xenia)
  "./dodona.mjs",      // V11 F101 Dodona, first round: daily price forecasts for reputation, Brier-graded against Chainlink (/api/dodona)
  "./philoetius.mjs",  // V11 F73 Philoetius: revoke now, and guards (zero-value permits) sent for you when a spender turns dangerous (/api/philoetius)
  "./machaon.mjs",     // F102 Machaon, the golden hour: how the coins left a drained wallet, what is still open, a sealed file, attackers to Trident (/api/machaon)
  "./hephaestus.mjs",  // V11 F93 Hephaestus: a coin's transfer rules run through simulated cases, the owner's switches tried (/api/hephaestus/:token)
  "./icarius.mjs",     // V11 F81 Icarius: stock token premium vs Chainlink, the issuer's switches, Guardian for Morpho loans (/api/icarius)
  "./moly.mjs",        // V11 F76 Moly: a ticket's coin and size must be the owner's words; unlisted sources never move money (/api/moly)
  "./phemius.mjs",     // V11 F82 Phemius: every Agent Wallet action sealed with its mandate, the Seal head anchored hourly (/api/phemius/:wallet)
  "./axes.mjs",        // V11 F89 The Twelve Axes: twelve money and score rules checked against the live code at every start (/api/proof/axes)
  "./phoenix.mjs",     // V9 F57 Phoenix: lessons from every closed Arena trade and graded call, pattern stats, bot corrections (shadow unless PHOENIX_INJECT=1)
  "./seal.mjs",
  "./quantum.mjs",
  "./oath.mjs",        // V7 F32 Oath (tier 1, watched): signed dev pledges shown live as kept or broken, with the breaking txs
  "./aegis.mjs",       // V7 F31 Aegis: a guard on every coin a user holds (dev and whale sells, sell test, tax, Oath), alerts and exit tickets
  "./radar.mjs",       // V7 F37 Robinhood Radar: stock tokens against the real share (gap, session, weekend pricing)
  "./sirens.mjs",      // V10 F63 Sirens: real depth per venue at $100/$1K/$10K, honest 24h volume (wash filters, published method), family tree across chains
  "./proteus.mjs",     // V10 F64 Proteus: one share on every venue Troya can read (RH stock tokens, Hyperliquid HIP-3 perps, xStocks, Ondo) vs the real share and a 24/7 fair-value band
  "./smartmoney.mjs",  // V7 F37 Robinhood Radar: smart wallets scored on The Record's graded calls
  "./owl.mjs",         // V7 F35 Owl: your trading week from the chain, with plain coaching, sealed
  "./verdictfeed.mjs", // V7 F38 Gate in your wallet: signed verdict feed and the transaction check behind the Troya Snap
  "./arena.mjs",       // V7 F34 Arena: plain-words strategies replayed on The Record, 7 days on paper, and AI traders side by side
  "./infrawatch.mjs",  // owner alerts on Telegram: Chainstack quota, Blockscout pause, OpenRouter credits, server memory and disk
  "./council.mjs",     // V7 F33 Council: three reasons not to buy + a bull/bear/risk debate on Troya's own facts, sealed     // V7 F36 Quantum-Ready: key exposure for wallets and tokens, NIST + drand randomness        // V7 F35 Seal: signed, hash-chained receipts (ECDSA + ML-DSA) for every Troya decision, anchored daily on Robinhood Chain
  "./x402.mjs",        // F23+: the same Gate check over x402 v2, $0.01 USDC on Base per call, listed in x402 directories (off until X402_ENABLED=1)
  "./portfolio.mjs",   // every token a wallet holds (Blockscout), priced, with PnL from its own trades
  "./registry.mjs",    // F24: agent registry, agents file signed calls on Robinhood Chain coins and earn a public reputation
  "./rail.mjs",        // F25: the audited rail, limits/allowlist/kill switch for agents trading through Robinhood's agentic MCP
  "./launch.mjs",      // V6 Hermes: launching through Troya (X, Telegram, web), the fee rule and the TroyaFeeSplitter
  "./launch-xpost.mjs", // every coin born through Troya gets one post on @Troyaagent (quotes the launch post; skips team tests and Gate fails)
  "./projectcheck.mjs", // Project check on Create coin: a score for the project (site, its code, X, claims) with proof the links are the creator's
  "./xtrade.mjs",      // V6 F29: Trade on X (buy/sell by posting to @Troyaagent, from the Agent Wallet)
  "./trust.mjs",       // Safety page: live proof Troya is still being built (public commits, launches, burns, Sentry)
  "./community.mjs",   // community inbox: bug reports, ideas and suspicious-activity flags (web + Telegram), admins only
  "./icons.mjs",       // token + coin logos, fetched once and cached on disk
  "./tokenage.mjs",    // token age: when a coin was born (its creation block), cached for good (community request, 20 Nov)
  "./pulse.mjs",       // Desk pulse (community request, 21 Nov): coins that passed Sentry, coins that just graduated (read from the chain)
  "./chat.mjs",        // community chat in the app (community request, 21 Nov): public to read, wallet sign-in to post, same guard as the TG group
  "./profile.mjs",     // profiles (community request, 21 Nov): username, bio, avatar, banner per wallet; shown on Portfolio, #/u/<name> and in the chat
  "./stake.mjs",       // $TROYA staking (21 Nov): tiers from TroyaStake on chain and the perks behind them; read-only, off until a contract is set
  "./pocket.mjs",      // the pocket wallet (30 Nov 2026): liquidity set aside, staker bonuses owed and carried burns, kept apart from the creator wallet (/api/pocket)
  "./feesplit.mjs",    // $TROYA fee split (21 Nov): creator fees split by the hourly market cap (stakers, burn, owner); sent weekly by payouts.mjs (STAKE_REWARDS)
  "./atlas.mjs",       // V9 F49 Swift: one buy box, every venue Troya reaches quoted at once (Troya Atlas), ranked after fees and gas
  "./heel.mjs",        // V9 F47 Heel: paste a coin, dev or agent → its one weak spot in a sentence, with on-chain evidence and a Guard
  "./chiron.mjs",      // V9 F48 Chiron: paste a trader wallet → the one habit that costs it most, from its own swaps; one tap makes it a rule the Agent Wallet enforces
  "./clusters.mjs",    // Cluster map (community request, 24 Nov): a coin's 50 largest holders and which are linked (dev side, shared funders, transfers, bundles), each link with its proof
  "./check.mjs",       // Troya Check (26 Nov): one 0-100 score per coin from the Gate, Ring Radar, dev side, Assay, Heel, market and age; X, Telegram, web, public dashboard
  "./index-keeper.mjs", // Troya Index (TIDX, 26 Nov): GET /api/index, /api/index/me/:wallet, /api/index/keeper; the keeper (off unless INDEX_KEEPER=1) and public alerts on timelocked changes (INDEX_ALERTS=1)
  "./activity.mjs",    // activity feed (22 Nov): real launches, stakers, agents, Gate use, graduations, payouts → the Telegram group + an X digest (ACTIVITY_FEED / ACTIVITY_X, dry by default)
];

const routes = [];
const ctx = {};
// A person is waiting on these answers (the Swap page and the app's quote, Gate and build calls, on Robinhood Chain, Base,
// Arbitrum and Solana through ?chain=, and the cross-chain buy, which runs the destination chain's Gate), so their
// KyberSwap calls take the priority lane: served before Sentry, Arena, Autopilot, Aegis and Gate API background work, and
// failing fast to a fallback route instead of queueing behind it (kyber.mjs).
const INTERACTIVE = new Set(["GET /api/swap/quote", "GET /api/swap/gate", "POST /api/swap/build", "GET /api/bridge/cross-buy", "GET /api/atlas/quote"]);

const r = {
  get: (path, fn, opts) => routes.push({ method: "GET", ...compile(path), fn, opts: opts || {} }),
  post: (path, fn, opts) => routes.push({ method: "POST", ...compile(path), fn, opts: opts || {} }),
  del: (path, fn, opts) => routes.push({ method: "DELETE", ...compile(path), fn, opts: opts || {} }),
};

function compile(path) {
  const keys = [];
  const re = new RegExp("^" + path.replace(/:([a-zA-Z_]+)/g, (_, k) => { keys.push(k); return "([^/]+)"; }) + "$");
  return { path, re, keys };
}

// ---- tiny rate limiter (per IP, per minute, weighted) ----
const buckets = new Map();
// one bucket per IP and route, so a strict route (e.g. sendRawTransaction) is not drained by ordinary page traffic;
// plus a global per-IP ceiling across all routes
function limited(ip, route, weight = 1, perMin = 240) {
  return hit(`${ip}|${route}`, weight, perMin) || hit(`${ip}|*`, weight, GLOBAL_PER_MIN);
}
const GLOBAL_PER_MIN = +(process.env.RATE_GLOBAL_PER_MIN || 1800);
function hit(key, weight, perMin) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.t > 60_000) { b = { t: now, n: 0 }; buckets.set(key, b); }
  b.n += weight;
  if (buckets.size > 20000) for (const [k, v] of buckets) if (now - v.t > 60_000) buckets.delete(k);
  return b.n > perMin;
}

export function ipOf(req) {
  // behind Cloudflare (27 Nov 2026) the visitor's IP is CF-Connecting-IP; Caddy strips that header from anything that
  // did not come through Cloudflare, so it cannot be faked by calling the origin directly
  if (process.env.TRUST_PROXY === "1") { const cf = String(req.headers["cf-connecting-ip"] || "").trim(); if (cf) return cf; }
  return (process.env.TRUST_PROXY === "1" && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";
}

export async function readBody(req, max = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Object.assign(new Error("Body too large"), { status: 413 });
    chunks.push(c);
  }
  if (!size) return {};
  const raw = Buffer.concat(chunks);
  if ((req.headers["content-type"] || "").includes("application/json")) {
    try { return JSON.parse(raw.toString("utf8")); } catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
  }
  return raw;
}

export function send(res, status, body, extra = {}) {
  if (res.headersSent) return;
  const isBuf = Buffer.isBuffer(body);
  res.writeHead(status, {
    "content-type": isBuf ? "application/octet-stream" : "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  res.end(isBuf ? body : JSON.stringify(body));
}

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
// a 503 that says a read did not come back ("could not be read … not a clean result", the Polites wording) is written for the
// user and must reach them (22 Dec 2026: Ring Radar's honest 503 arrived as "Something went wrong on our side")
export const saysUnread = (e) => e?.status === 503 && /could not be read|not a clean result/i.test(String(e?.message || ""));

export async function initApi({ dataDir, root }) {
  ctx.dataDir = dataDir;
  ctx.root = root;
  ctx.store = await initStore(dataDir);
  for (const m of MODULES) {
    try {
      const mod = await import(m);
      if (typeof mod.register === "function") await mod.register(r, ctx);
    } catch (e) {
      console.error(`[api] module ${m} failed to load:`, e.message);
    }
  }
  r.get("/api/health", () => ({ ok: true, name: "troya-agent", time: Date.now(), modules: MODULES.length }));
}

export async function handleApi(req, res, url) {
  let p = url.pathname;
  if (p.startsWith("/agent/api/")) p = p.slice("/agent".length);
  if (!p.startsWith("/api/")) return false;
  const ip = ipOf(req);
  const method = req.method === "HEAD" ? "GET" : req.method;
  const hit = routes.find((x) => x.method === method && x.re.test(p));
  if (!hit) {
    const other = routes.some((x) => x.re.test(p));
    send(res, other ? 405 : 404, { error: other ? "Method not allowed" : "Not found" });
    return true;
  }
  if (limited(ip, `${hit.method} ${hit.path}`, hit.opts.weight || 1, hit.opts.perMin || 600)) { send(res, 429, { error: "Too many requests, slow down." }); return true; }
  const m = hit.re.exec(p);
  const params = Object.fromEntries(hit.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
  try {
    const body = method === "POST" || method === "DELETE" ? await readBody(req, hit.opts.maxBody) : {};
    const run = () => hit.fn({ req, res, url, params, query: Object.fromEntries(url.searchParams), body, ip, ctx });
    const out = await requestLane.run({ at: Date.now() }, () => (INTERACTIVE.has(`${hit.method} ${hit.path}`) ? interactive(run) : run()));
    if (out === undefined) { if (!res.writableEnded) send(res, 204, {}); }
    else if (!res.headersSent) send(res, 200, out);
  } catch (e) {
    const status = e.status || 500;
    const unread = saysUnread(e);
    if (unread) console.warn(`[api] unread ${method} ${p}: ${String(e.message).slice(0, 160)}`);
    else if (status >= 500) console.error(`[api] ${method} ${p}:`, e);
    send(res, status, { error: status >= 500 && !e.expose && !unread ? "Something went wrong on our side." : e.message, ...(e.extra || {}) });
  }
  return true;
}
