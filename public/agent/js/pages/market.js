// Market (#/market): Robinhood Chain board (default), tokenized stocks, Hyperliquid perps and spot.
import { h, clear, useCss, pageHead, seg, table, sparkline, pctEl, usd, tiny, compact, every, debounce, emptyState, tokenIcon, coinIcon, padLogo, chainLogo, infoTip, ago } from "../ui.js";
import { api, cached } from "../api.js";
import { chromeIcon } from "../../desk/chrome-icons.js";
import { LAUNCHPADS, padName, tokenCell, priceCell, ethAmount, usdCell, mcapCell, ageText, agePill, updatedText, fmtFunding, fmtApr, perpPrice, perpTicker, perpName, perpSub, perpCategory, PERP_CATS, BUY_ETH, buyHref } from "../marketlib.js";
const TROYA_CA = window.SITE?.ca || "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074";   // pinned on the board
// phones: price on top, market cap under it (instead of the ETH price), so the board stays three columns wide
// token age (community request, 20 Nov 2026): when the coin was born, from its creation block (/api/token-age). The board's
// createdAt is the main pool's date, so a coin that graduated to Uniswap looked as old as its graduation; it stays the
// fallback until the birth is read.
const BORN = new Map();
const bornOf = (t) => BORN.get(String(t.address || "").toLowerCase()) || t.bornAt || t.createdAt || null;   // bornAt: the server's copy of the same birth
const priceMcCell = (t) => h("div", { class: "pcell" }, h("span", {}, t.priceUsd != null ? `$${tiny(t.priceUsd)}` : "–"), h("span", { class: "sub" }, t.mcapUsd > 0 ? `MC ${usd(t.mcapUsd, { compact: true })}` : "MC –"), staleNote(t));   // the age is a pill beside the name
// Liquidity is the money side of a coin's pools (ETH, USDG or stock tokens): what a seller can take out. The pool total
// also counts the coin at the pool's own price (MOW: $18.6M on 0.81 ETH), so it only shows in the tooltip.
const liqTip = (t) => (t.liquidityUsd != null ? (t.realLiquidityUsd != null ? `${usd(t.liquidityUsd, { compact: true })} incl. the coin side` : `Pool total ${usd(t.liquidityUsd, { compact: true })} incl. the coin side; the ETH or USDG side is not read yet`) : "");
const liqCell = (t) => h("div", { class: "pcell", title: liqTip(t) }, h("span", {}, t.realLiquidityUsd != null ? usd(t.realLiquidityUsd, { compact: true }) : "–"));
// a price the index has not refreshed for 15 minutes is dimmed and says how old it is (server clock: board.now)
let boardNow = 0;
const STALE_MS = 15 * 60_000;
const ageOf = (t) => (t.priceAt ? (boardNow || Date.now()) - t.priceAt : 0);
const ageWords = (ms) => (ms < 3600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.floor(ms / 3600_000)} h`);
const staleNote = (t) => (ageOf(t) > STALE_MS ? h("span", { class: "sub warnc" }, `price ${ageWords(ageOf(t))} old`) : null);

// "7h ago" as a pill for the Graduated tab; under a day it reads bright like a fresh coin's age
const gradPill = (t) => { const a = ago(t.at); return h("span", { class: `age-pill mk-grad-pill${Date.now() - t.at < 86400_000 ? " fresh" : ""}`, title: `Graduated ${new Date(t.at).toLocaleString()} (block ${t.block ?? "?"})` }, a === "–" ? "just now" : `${a} ago`); };

const PAGE = 50;
const NARROW = matchMedia("(max-width: 720px)").matches;
// the long lists (Stocks, Perps, Spot) build 60 rows and a "Show more": 300 perps used to build 300 rows at once
const STEP = 60;
function moreBar(onMore) {
  const el = h("div", { class: "mk-more" });
  el.paint = (shown, total) => clear(el,
    total > shown ? h("button", { class: "btn sm", type: "button", onclick: onMore }, `Show ${Math.min(STEP, total - shown)} more`) : null,
    total > STEP ? h("span", { class: "fine muted" }, `${shown.toLocaleString()} of ${total.toLocaleString()}`) : null);
  return el;
}
// a narrow Buy on a coin's row: Swap opens with the coin and BUY_ETH filled in; the Gate and the user's own signature
// still come first there. The row's own click (the token page) stays out of it.
const buyCol = { key: "buy", label: "", cls: "mk-buy-c", render: (t) => (t.tradable && /^0x[0-9a-fA-F]{40}$/.test(String(t.address || ""))
  ? h("a", { class: "mk-buy", href: buyHref(t.address), title: `Open Swap with ${BUY_ETH} ETH for ${t.symbol || "this coin"}; the Gate checks it before you sign`, "aria-label": `Buy ${t.symbol || "this coin"} on Troya Swap`, onclick: (e) => e.stopPropagation() }, "Buy")
  : null) };

export async function mount(view, { go, query }) {
  useCss("home");
  useCss("market");
  // #/market?tab=graduated (the Desk's "See all graduated") opens the Robinhood Chain board on its Graduated category
  if (query.tab === "graduated") query = { ...query, tab: "robinhood", cat: "graduated" };
  let tab = ["robinhood", "stocks", "perps", "spot"].includes(query.tab) ? query.tab : "robinhood";
  let stopTab = null;

  const body = h("div");
  const tabSeg = seg([{ value: "robinhood", label: h("span", { class: "seg-ico" }, chainLogo("robinhood", 14), "Robinhood Chain") }, { value: "stocks", label: h("span", { class: "seg-ico" }, chainLogo("robinhood", 14), "Stocks") }, { value: "perps", label: h("span", { class: "seg-ico" }, chainLogo("hyperliquid", 14), "Perps") }, { value: "spot", label: h("span", { class: "seg-ico" }, chainLogo("hyperliquid", 14), "Spot") }], tab, (v) => {
    tab = v;
    history.replaceState(null, "", `#/market${v === "robinhood" ? "" : `?tab=${v}`}`);
    show();
  });
  const head = pageHead("Market", null, { badge: "Mainnet" });
  head.classList.add("mk-head");
  const sub = h("p", { class: "mk-desc" });   // phones hide it: the header took 40% of the first screen there
  head.append(sub);
  // the header's spare room carries ten of Troya's tools, one tap each (lynx_evo, 5 Dec 2026: "instead of just a display
  // without function"); the same names and icons as the menu, so they translate with it
  const FEATS = [["check", "Troya Check", "/check"], ["gate", "Gate a coin", "#/gate"], ["aicalls", "AI calls", "#/registry"],
    ["trident", "Check before signing", "#/trident"], ["heel", "Find the weak spot", "#/heel"], ["warroom", "War Room", "#/warroom"],
    ["hippodrome", "Troya Launches", "#/troya-launches"], ["proteus", "One stock, many seas", "#/proteus"], ["sirens", "Real depth", "#/sirens"],
    ["chiron", "Trader habits", "#/chiron"]];
  head.append(h("nav", { class: "mk-feats", "aria-label": "Troya tools" },
    FEATS.map(([ic, t, href]) => h("a", { class: "mk-feat", href }, chromeIcon(ic) || "", h("span", {}, t)))));
  // the other networks moved from beside these tabs to the board's own Network row (robinhoodTab), lynx_evo, 6 Dec 2026
  clear(view, head, h("div", { class: "mk-top" }, tabSeg), body);

  function show() {
    try { stopTab?.(); } catch {}
    clear(body);
    const subs = {
      robinhood: "Coins on Robinhood Chain (chain 4663): Pons curves, Uniswap pools and every launchpad GeckoTerminal tracks, with live prices in USD and ETH.",
      stocks: "Tokenized stocks and ETFs on Robinhood Chain, priced from their on-chain pools.",
      perps: "Every Hyperliquid perpetual, including the stocks, indices and commodities listed by trade.xyz. Mark price, funding and open interest are live.",
      spot: "Hyperliquid spot pairs with their live mark and 24h activity.",
    };
    sub.textContent = subs[tab];
    stopTab = ({ robinhood: robinhoodTab, stocks: stocksTab, perps: perpsTab, spot: spotTab })[tab](body, go, query);
  }
  show();
  return () => { try { stopTab?.(); } catch {} };
}

/* ---------------- Robinhood Chain ---------------- */
function robinhoodTab(box, go, query) {
  // each category has its default order: picks keep Troya's own, New lists the youngest first, the rest the busiest
  const catSort = (k, sort) => (k === "picks" ? "picks" : k === "new" ? "newest" : sort === "newest" || sort === "picks" || !sort ? "volume" : sort);
  const cat0 = ["picks", "trending", "new", "graduated", "bonding", "all"].includes(query.cat) ? query.cat : "picks";
  const state = { q: query.q || "", launchpad: query.pad || "all", sort: catSort(cat0), dir: "desc", offset: 0, showAll: false, cat: cat0 };
  const CATS = [["picks", "Troya picks", "Picked by Troya from live data: at least $10K of real liquidity (the ETH, USDG or stock-token side of its pools), 40+ trades and $2K+ volume today, volume under 25 times that liquidity, the 10 largest wallets under 80% and not down 40% today; real buyers, spread-out holders and listed socials rank it higher. A read of the data, not advice. Run the Gate before you buy."], ["trending", "Trending", "Real trading today: $1K+ volume and 20+ trades in 24 hours"], ["new", "New", "Born in the last 72 hours, newest first: on a Pons curve, just graduated, or launched straight into a pool"], ["graduated", "Graduated", "Pons coins whose bonding curve filled in the last 7 days and moved to their own Uniswap v4 pool, newest first. Read from Robinhood Chain: the pool's creation with the Pons hook, confirmed by the Pons factory; the time is the block's own time."], ["bonding", "Bonding", "Still on a Pons bonding curve, before graduation"], ["all", "All", "Every coin Troya can route"]];
  const catBar = h("div", { class: "mk2-cats", role: "tablist" });
  // phones show two lines of the note; a tap opens the rest
  const catNote = h("p", { class: "fine muted mk2-catnote", onclick: () => catNote.classList.toggle("open") });
  // the row is drawn at once with "–" for the counts, so nothing below it moves when the numbers arrive
  let lastCatCounts = null, gradTotal = null;
  const paintCats = (counts = lastCatCounts) => {
    lastCatCounts = counts || null;
    if (gradTotal != null) counts = { ...(counts || {}), graduated: gradTotal };
    clear(catBar, CATS.map(([k, label, tip]) => h("button", { type: "button", role: "tab", "aria-selected": String(state.cat === k), title: tip, onclick: () => {
      if (state.cat === k) return;
      if (k === "graduated" || state.cat === "graduated") reqId++;   // a board read still on its way does not paint over the other view
      const was = state.sort;
      state.cat = k; state.offset = 0; state.sort = catSort(k, was);
      if (state.sort !== was) state.dir = "desc";
      // the arrow follows the order the new category uses (Trending lost it after Troya picks)
      tbl.setSort(state.sort === "picks" ? null : state.sort, state.dir);
      history.replaceState(null, "", `#/market${k === "picks" ? "" : k === "graduated" ? "?tab=graduated" : `?cat=${k}`}`);
      catNote.classList.remove("open");
      paintCats();
      load();
    } }, label, h("span", { class: "ct" }, counts?.[k] != null ? String(counts[k]) : "–"))));
    catNote.textContent = (CATS.find(([k]) => k === state.cat) || [])[2] || "";
  };
  paintCats();
  let reqId = 0;
  const search = h("input", { class: "input search", type: "search", placeholder: "Search symbol, name or address", value: state.q, "aria-label": "Search tokens" });
  const chips = h("div", { class: "chips" });
  let pinnedOn = false, pinCache = null;
  const troyaRow = async () => {
    if (pinCache && Date.now() - pinCache.at < 60_000) return pinCache.row;
    const d = await api.get(`market/robinhood?${new URLSearchParams({ q: TROYA_CA, limit: "1", tradable: "0", cat: "all" })}`);
    const row = (d.tokens || []).find((t) => String(t.address).toLowerCase() === TROYA_CA.toLowerCase()) || null;
    pinCache = { at: Date.now(), row };
    return row;
  };
  // the network switch sits on the board (lynx_evo, 6 Dec 2026, on a phone screenshot: the Base / Arbitrum / Solana buttons took
  // a block at the top; "move it here … when clicked it will switch chains"). Robinhood Chain is Troya's own board; Base,
  // Arbitrum and Solana list what is trending there, and a tap opens Swap on that network, where the Gate runs before a buy.
  // (26–27 Nov 2026 the same member asked for the other networks to be visible on the Market: they still are, one row lower.)
  const NETS = [["robinhood", "Robinhood"], ["base", "Base"], ["arbitrum", "Arbitrum"], ["solana", "Solana"]];
  const netName = (k) => (NETS.find(([x]) => x === k) || [k, k])[1];
  state.net = NETS.some(([k]) => k === query.net) ? query.net : "robinhood";
  const netRow = h("div", { class: "chips mk-net", role: "group", "aria-label": "Network" });
  const paintNet = () => clear(netRow,
    h("span", { class: "mk-chips-l" }, "Network", infoTip("Robinhood Chain is Troya's own board: every coin with a real pool, checked by Troya Gate. Base, Arbitrum and Solana show the coins trending there right now; tap one to open Swap on that network, where Troya Gate checks it before you sign. Cross-chain buy pays with ETH on Base or Arbitrum and lands a Robinhood Chain coin in your wallet in one step.")),
    NETS.map(([k, label]) => h("button", { class: "chip", type: "button", "aria-pressed": String(state.net === k), onclick: () => {
      if (state.net === k) return;
      state.net = k; reqId++;                     // a board read still on its way does not paint over the network list
      history.replaceState(null, "", k === "robinhood" ? `#/market${state.cat === "picks" ? "" : state.cat === "graduated" ? "?tab=graduated" : `?cat=${state.cat}`}` : `#/market?net=${k}`);
      paintNet();
      load();
    } }, chainLogo(k, 14), label)),
    h("a", { class: "chip mk-net-x", href: "#/swap?chain=base", title: "Pay with ETH on Base, receive the Robinhood Chain coin in your wallet in one step" }, "Cross-chain buy →"));
  paintNet();
  const netHref = (t) => `#/swap?chain=${t.chain}&out=${encodeURIComponent(t.address)}`;
  const netTbl = table({
    onRow: (t) => go(netHref(t)),
    href: (t) => netHref(t),
    emptyText: "Nothing trending to show on this network right now. Try again in a few minutes.",
    cols: [
      { key: "rank", label: "#", render: (t, i) => h("span", { class: "rank" }, i + 1), cls: "rank", hide: NARROW },
      { key: "token", label: "Token", align: "l", render: (t) => tokenCell({ ...t, tradable: true }) },
      { key: "price", label: NARROW ? "Price · MC" : "Price", render: (t) => (NARROW ? priceMcCell(t) : priceCell(null, t.priceUsd)) },
      { key: "change", label: "24h", render: (t) => (t.change24h != null ? pctEl(t.change24h) : h("span", { class: "muted" }, "–")) },
      { key: "volume", label: "24h volume", render: (t) => usdCell(t.volume24hUsd, null), hide: NARROW },
      { key: "liquidity", label: "Pool", render: (t) => h("div", { class: "pcell", title: "The pool's total value, both sides" }, h("span", {}, t.liquidityUsd != null ? usd(t.liquidityUsd, { compact: true }) : "–")), hide: NARROW },
      { key: "mcap", label: "Mkt cap", render: (t) => (t.mcapUsd > 0 ? h("div", { class: "pcell" }, h("span", {}, usd(t.mcapUsd, { compact: true }))) : h("span", { class: "muted" }, "–")), hide: NARROW },
      { key: "swap", label: "", cls: "mk-buy-c", render: (t) => h("a", { class: "mk-buy", href: netHref(t), title: `Open Swap on ${netName(t.chain)} for ${t.symbol || "this coin"}; the Gate checks it before you sign`, onclick: (e) => e.stopPropagation() }, "Swap") },
    ],
  });
  const netPanel = h("div", { class: "panel mk-panel mk-netp" }, netTbl);
  const netFoot = h("div", { class: "mk-foot" });
  let netReq = 0;
  async function loadNet() {
    const id = ++netReq, chain = state.net;
    netTbl.setLoading(8);
    clear(netFoot, h("p", {}, `Reading what is trending on ${netName(chain)}…`));
    try {
      const d = await api.get(`market/trending-net?chain=${chain}`);
      if (id !== netReq || state.net !== chain) return;
      const rows = (d.coins || []).filter((t) => t.address && t.symbol);
      netTbl.setRows(rows);
      clear(netFoot,
        h("p", {}, d.warming && !rows.length ? `The ${netName(chain)} list is still loading after a restart; it fills within a minute.` : `${rows.length} coin${rows.length === 1 ? "" : "s"} trending on ${netName(chain)} · ${updatedText(d.at)}.`),
        h("p", {}, `${d.source || ""} Many coins copy popular names: check the address before you swap.`));
    } catch (e) {
      if (id !== netReq) return;
      netTbl.setRows([]);
      clear(netFoot, h("p", {}, `Could not load ${netName(chain)}: ${e.message}`));
    }
  }
  const untradable = h("button", { class: "link fine", type: "button" });
  const foot = h("div", { class: "mk-foot" });
  const pager = h("div", { class: "pager" });
  const notice = h("div");
  const tbl = table({
    // Troya picks keep their own order, so no column claims to sort them
    sort: state.sort === "picks" ? null : { key: state.sort, dir: state.dir },
    onSort: (key, dir) => { state.sort = key; state.dir = dir; state.offset = 0; load(); },
    onRow: (t) => go(`#/token/${t.address}`),
    href: (t) => `#/token/${t.address}`,
    emptyText: "No token matches.",
    cols: [
      { key: "rank", label: "#", render: (t, i) => (t._pinned ? h("span", { class: "rank mk-pin-rank", title: "Pinned: Troya's own coin, not a ranking" }, "•") : h("span", { class: "rank" }, state.offset + i + 1 - (pinnedOn ? 1 : 0))), cls: "rank", hide: NARROW },
      // the age rides beside the name on phones (desktop has its own Age column next to the coin); a pick's reasons stay on
      // one line, the full list in the tooltip, so a pick row is as tall as any other
      { key: "token", label: "Token", align: "l", render: (t) => { const cell = tokenCell(t, { flagUntradable: true, age: NARROW ? bornOf(t) : null }); if (t._pinned) return h("div", { class: "mk2-pick" }, cell, h("p", { class: "mk-pin-tag", title: "Pinned on every tab: Troya's own coin. Not a ranking and not a Troya pick." }, "Pinned · Troya's coin")); return state.cat === "picks" && t.pick?.why?.length ? h("div", { class: "mk2-pick" }, cell, h("p", { class: "mk2-why", title: t.pick.why.join(" · ") }, t.pick.why.join(" · "))) : cell; } },
      { key: "newest", label: "Age", sort: true, cls: "mk-age-c", render: (t) => agePill(bornOf(t)) || h("span", { class: "muted" }, "–"), hide: NARROW },
      { key: "price", label: NARROW ? "Price · MC" : "Price", sort: true, render: (t) => { if (NARROW) return priceMcCell(t); const c = priceCell(t.priceEth, t.priceUsd), n = staleNote(t); if (n) c.append(n); return c; } },
      { key: "chart", label: NARROW ? "24h" : "24h chart", render: (t) => (NARROW ? h("div", { class: "mk-spark-c" }, sparkline(t.spark, { w: 56, h: 22 }), pctEl(t.change24h)) : sparkline(t.spark, { w: 84, h: 30 })), cls: "mk-spark" },
      { key: "change", label: "24h", sort: true, render: (t) => pctEl(t.change24h), hide: NARROW },
      { key: "volume", label: "24h volume", sort: true, render: (t) => usdCell(t.volume24hUsd, t.volume24hEth), hide: NARROW },
      { key: "liquidity", label: "Liquidity", sort: true, render: (t) => liqCell(t), hide: NARROW },
      { key: "mcap", label: "Mkt cap", sort: true, render: (t) => mcapCell(t), hide: NARROW },
      { key: "holders", label: "Holders", sort: true, render: (t) => (t.holders != null ? h("div", { class: "pcell" }, h("span", {}, compact(t.holders, 1).replace(/\.0(?=[KMB]$)/, "")), t.top10Pct != null ? h("span", { class: `sub ${t.top10Pct > 60 ? "warnc" : ""}`, title: "Share held by the 10 largest wallets" }, `top 10 ${t.top10Pct.toFixed(0)}%`) : null) : h("span", { class: "muted" }, "–")), hide: NARROW },
      { key: "txns", label: "Trades 24h", sort: true, render: (t) => (t.txns24h != null ? compact(t.txns24h, 1) : "–"), hide: NARROW },
      buyCol,
    ],
  });
  // Desk 2.0: the four busiest coins as cards above the board. Four placeholders hold their place until the data
  // lands, so the categories and the board do not jump down when the cards arrive.
  const topBox = h("div", { class: "mk2-top mk3-top" });   // mk3: the compact cards (community request, 23 Nov)
  // what the cards are (lynx_evo, 29 Nov 2026: "what does the box with Paper and MOW mean, what is it for?")
  const topTitle = h("b", {}, "Busiest today"), topSub = h("span", {}, "The 4 Robinhood Chain coins with the most trading in the last 24 hours. Tap one for its chart, Troya Check and Buy.");
  const topHead = h("div", { class: "mk-top-h" }, topTitle, topSub);
  // lynx_evo (29 Nov 2026): smaller cards with market cap, volume and X, and trending coins from every network Troya trades
  // on, not only Pons or Uniswap: up to 20, taken in turn from Robinhood Chain, Base, Arbitrum and Solana
  let trendPainted = false;
  const NET_NAME = { robinhood: "Robinhood", base: "Base", arbitrum: "Arbitrum", solana: "Solana" };
  const trendHref = (t) => (t.chain === "robinhood" ? `#/token/${t.address}` : `#/swap?chain=${t.chain}&out=${encodeURIComponent(t.address)}`);
  const paintTrend = (d) => {
    const coins = (d?.coins || []).filter((t) => t.address && t.symbol);
    if (coins.length < 6 || state.q || state.offset !== 0 || state.launchpad !== "all" || state.net !== "robinhood") return;
    trendPainted = true; topPainted = true;
    clear(topTitle, "Trending on Troya's networks");
    clear(topSub, "Robinhood Chain, Base, Arbitrum and Solana, mixed. Swipe for more; tap a coin to open it.");
    topBox.classList.add("mk4-strip");
    clear(topBox, coins.map((t) => h("div", { class: "mk4-card", role: "link", tabindex: "0", title: `${t.name || t.symbol} on ${NET_NAME[t.chain] || t.chain}`, onclick: () => go(trendHref(t)), onkeydown: (e) => { if (e.key === "Enter") go(trendHref(t)); } },
      h("div", { class: "mk4-h" }, tokenIcon({ address: t.address, symbol: t.symbol, image: t.image, chain: t.chain }, "sm"),
        h("span", { class: "mk4-sym" }, h("b", {}, t.symbol), h("small", {}, chainLogo(t.chain, 10), NET_NAME[t.chain] || t.chain)),
        t.x ? h("a", { class: "mk4-x", href: t.x, target: "_blank", rel: "noopener nofollow", title: "X account", onclick: (e) => e.stopPropagation(), "aria-label": `${t.symbol} on X` }, "𝕏") : null),
      h("div", { class: "mk4-p" }, h("span", {}, t.priceUsd != null ? `$${tiny(t.priceUsd)}` : "–"), t.change24h != null ? pctEl(t.change24h) : null),
      h("div", { class: "mk4-f" }, h("span", {}, h("i", {}, "MC "), t.mcapUsd != null ? usd(t.mcapUsd, { compact: true }) : "–"), h("span", {}, h("i", {}, "Vol "), t.volume24hUsd != null ? usd(t.volume24hUsd, { compact: true }) : "–")))));
    topHead.hidden = false; topBox.hidden = false;
  };
  if (!state.q && state.offset === 0 && state.launchpad === "all") api.get("market/trending-mix").then(paintTrend).catch(() => {});
  let topPainted = false;
  if (!state.q && state.offset === 0 && state.launchpad === "all") clear(topBox, [0, 1, 2, 3].map(() => h("div", { class: "mk2-card mk2-card-sk", "aria-hidden": "true" }, h("div", { class: "sk", style: { height: "40px", width: "60%" } }), h("div", { class: "sk", style: { height: "22px", width: "70%" } }), h("div", { class: "sk", style: { height: "14px", width: "85%" } }))));
  const paintTop = (rows) => !trendPainted && (topPainted = true) && clear(topBox, rows.slice(0, 4).map((t, i) => h("a", { class: "mk2-card", href: `#/token/${t.address}` },
    h("div", { class: "mk2-c-h" }, tokenIcon({ ...t, chain: "robinhood" }), h("span", {}, h("b", {}, t.symbol), h("small", {}, i === 0 ? "Busiest today" : t.launchpad ? padName(t.launchpad) : "Robinhood Chain", bornOf(t) ? ` · ${ageText(bornOf(t))} old` : "")), h("span", { class: "mk2-rank" }, `#${i + 1}`)),
    h("div", { class: "mk2-c-p" }, t.priceUsd != null ? `$${tiny(t.priceUsd)}` : "–"),
    h("div", { class: "mk2-c-f" }, pctEl(t.change24h), h("span", {}, `vol ${t.volume24hUsd != null ? usd(t.volume24hUsd, { compact: true }) : "–"}`), h("span", { title: liqTip(t) }, `liq ${t.realLiquidityUsd != null ? usd(t.realLiquidityUsd, { compact: true }) : "–"}`)),
    h("i", { class: "mk2-bar", style: { "--w": `${Math.min(100, Math.abs(t.change24h || 0))}%` }, "data-dir": (t.change24h || 0) >= 0 ? "up" : "down" }))));
  // Graduated (community request, 24 Nov 2026): the Desk's "Just graduated" lane as a full list, in the board's table style.
  // The rows come from /api/pulse/graduated (the chain's own record of each graduation) with the board's price fields.
  const grad = { rows: [], sort: "at", dir: "desc", loaded: false, data: null };
  const gradTbl = table({
    sort: { key: "at", dir: "desc" },
    onSort: (key, dir) => { grad.sort = key; grad.dir = dir; paintGrad(); },
    onRow: (t) => go(`#/token/${t.address}`),
    href: (t) => `#/token/${t.address}`,
    emptyText: "No Pons coin graduated in the last 7 days.",
    cols: [
      { key: "token", label: "Token", align: "l", render: (t) => h("div", { class: "mk-grad-tok" }, tokenCell(t, { tag: !NARROW }),
        // phones: when it graduated and how big the curve was ride under the name (no room for their own columns)
        NARROW ? h("p", { class: "mk-grad-line" }, gradPill(t), t.curve ? h("span", {}, t.curve) : null, t.change24h != null ? pctEl(t.change24h) : null) : null) },
      { key: "at", label: "Graduated", sort: true, cls: "mk-grad-c", render: (t) => gradPill(t), hide: NARROW },
      { key: "threshold", label: "Curve filled", sort: true, render: (t) => (t.curve ? h("span", { title: t.pair?.address && t.pair.address !== "native" ? `Paired with ${t.pair.symbol} (${t.pair.address})` : "Paired with ETH" }, t.curve) : h("span", { class: "muted" }, "–")), hide: NARROW },
      { key: "price", label: NARROW ? "Price · MC" : "Price", render: (t) => (NARROW ? priceMcCell(t) : priceCell(t.priceEth, t.priceUsd)) },
      { key: "change", label: "24h", sort: true, render: (t) => (t.change24h != null ? pctEl(t.change24h) : h("span", { class: "muted" }, "–")), hide: NARROW },
      { key: "volume", label: "24h volume", sort: true, render: (t) => usdCell(t.volume24hUsd, t.volume24hEth), hide: NARROW },
      { key: "liquidity", label: "Liquidity", sort: true, render: (t) => liqCell(t), hide: NARROW },
      { key: "mcap", label: "Mkt cap", sort: true, render: (t) => (t.mcapUsd > 0 ? h("div", { class: "pcell" }, h("span", {}, `≈ ${usd(t.mcapUsd, { compact: true })}`)) : h("span", { class: "muted" }, "–")), hide: NARROW },
      { key: "acts", label: "", cls: "mk-buy-c mk-grad-a", render: (t) => h("div", { class: "mk-grad-acts" },
        buyCol.render(t),
        h("span", { class: "mk-grad-links" },
          h("a", { href: `#/gate/${t.address}`, title: `Run the Gate on ${t.symbol || "this coin"}`, onclick: (e) => e.stopPropagation() }, "Gate"),
          t.tx ? h("a", { href: `https://robinhoodchain.blockscout.com/tx/${t.tx}`, target: "_blank", rel: "noopener", title: "The graduation transaction on Blockscout", onclick: (e) => e.stopPropagation() }, NARROW ? "Tx" : "Graduation tx") : null)) },
    ],
  });
  const gradNotice = h("div");
  const gradFoot = h("div", { class: "mk-foot" });
  const gradPanel = h("div", { class: "panel mk-panel mk-grad" }, gradTbl);
  const filters = h("div", { class: "mk-filters" }, netRow, search, chips);
  const boardPanel = h("div", { class: "panel mk-panel" }, tbl);
  const sub2 = h("div", { class: "mk-sub" }, untradable);
  clear(box, topHead, topBox, catBar, catNote, filters, notice, gradNotice, boardPanel, gradPanel, netPanel, pager, sub2, foot, gradFoot, netFoot);
  // one view at a time: the board (its cards, launchpad chips, pager) or the Graduated list
  const applyMode = () => {
    const n = state.net !== "robinhood", g = !n && state.cat === "graduated";
    for (const el of [boardPanel, pager, sub2, foot, notice, chips]) el.hidden = g || n;
    for (const el of [gradPanel, gradFoot, gradNotice]) el.hidden = !g;
    for (const el of [catBar, catNote, search]) el.hidden = n;
    for (const el of [netPanel, netFoot]) el.hidden = !n;
    topBox.hidden = g || n || !!state.q; topHead.hidden = topBox.hidden;
    search.placeholder = g ? "Search graduated coins" : "Search symbol, name or address";
  };
  applyMode();
  // the count on the Graduated tab, also while another category is open
  const readGrad = async () => {
    const d = await api.get("pulse/graduated?limit=200");
    gradTotal = Number.isFinite(d.total) ? d.total : (d.items || []).length;
    paintCats();
    return d;
  };

  // the launchpad counts are the whole board's (every category), which is why the strip says "On the board": Troya picks
  // can show 20 coins while All says 255
  function renderChips(counts) {
    const list = [["all", "All"], ...LAUNCHPADS.filter(([k]) => counts?.[k] || k === state.launchpad)];
    const n = (k) => (counts?.[k] != null ? compact(counts[k], 1).replace(/\.0(?=[KMB]$)/, "") : null);
    clear(chips, h("span", { class: "mk-chips-l" }, "On the board"), list.map(([k, label]) => h("button", { class: "chip", type: "button", "aria-pressed": String(state.launchpad === k), title: n(k) != null ? `${label}: ${Number(counts[k]).toLocaleString()} coins on the board, across every category` : null, onclick: () => { state.launchpad = k; state.offset = 0; load(); } },
      k === "all" ? null : padLogo(k, 14), label, h("span", { class: "ct" }, n(k) ?? "–"))));
  }
  renderChips();
  async function load() {
    applyMode();
    if (state.net !== "robinhood") return loadNet();
    if (state.cat === "graduated") return loadGrad();
    const id = ++reqId;
    tbl.setLoading(10);
    const qs = new URLSearchParams({ q: state.q, launchpad: state.launchpad, sort: state.sort, dir: state.dir, offset: String(state.offset), limit: String(PAGE), tradable: state.showAll ? "0" : "1", cat: state.q ? "all" : state.cat });
    try {
      // a name or ticker also asks the full-chain search, so a coin outside the board still shows up (real coin first)
      const named = state.q && !/0x[0-9a-fA-F]{40}/.test(state.q) && state.offset === 0 && state.launchpad === "all";
      const [d, s] = await Promise.all([api.get(`market/robinhood?${qs}`), named ? api.get(`search/coins?${new URLSearchParams({ q: state.q, limit: "20" })}`).catch(() => null) : null]);
      if (id !== reqId) return;
      boardNow = d.now || 0;
      renderChips(d.counts);
      paintCats(d.catCounts);
      let rows = d.tokens || [];
      if (s?.coins?.length) {
        const by = new Map(rows.map((t) => [String(t.address).toLowerCase(), t]));
        const first = s.coins.filter((c) => c.kind !== "major").map((c) => by.get(c.address) || { address: c.address, symbol: c.symbol, name: c.name, image: c.image, priceUsd: c.priceUsd, liquidityUsd: c.liquidityUsd, realLiquidityUsd: c.realLiquidityUsd ?? null, volume24hUsd: c.volume24hUsd, change24h: c.change24h, launchpad: c.launchpad, stock: c.kind === "stock", tradable: c.tradable });
        const seen = new Set(first.map((t) => String(t.address).toLowerCase()));
        rows = [...first, ...rows.filter((t) => !seen.has(String(t.address).toLowerCase()))];
        d.total = Math.max(d.total || 0, rows.length);
      }
      // $TROYA pinned on top of every category (lynx_evo, 6 Dec 2026: "always displayed at the top … even if I click on bonding,
      // new, trending … the platform token must have a special place"): its own row, marked as pinned, with no rank, so no
      // list pretends it ranked there; it leaves its natural place on the page so it is not shown twice
      pinnedOn = false;
      if (!state.q && state.offset === 0 && state.launchpad === "all") {
        const pin = await troyaRow().catch(() => null);
        if (id !== reqId) return;
        if (pin) { rows = [{ ...pin, _pinned: true }, ...rows.filter((t) => String(t.address).toLowerCase() !== TROYA_CA.toLowerCase())]; pinnedOn = true; }
      }
      const paintRows = () => {
        tbl.setRows(rows);
        // rows whose price is over 15 minutes old are dimmed (the price cell says how old); the table helper has no row class
        tbl.querySelectorAll("tbody > tr").forEach((tr, i) => {
          const t = rows[i], old = t && !t._pinned && ageOf(t) > STALE_MS;
          tr.classList.toggle("mk-pinrow", !!t?._pinned);
          tr.style.opacity = old ? ".55" : "";
          tr.title = old ? `This price is ${ageWords(ageOf(t))} old: no source has refreshed this coin since.` : "";
        });
      };
      paintRows();
      // the real births for this page: known ones come back at once, the rest are read in the background and asked again
      const askAges = async (tries) => {
        const need = rows.map((t) => String(t.address || "").toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a) && !BORN.has(a));
        if (!need.length) return;
        const r = await api.post("token-age", { addresses: need.slice(0, 60) }).catch(() => null);
        if (id !== reqId || !r?.ages) return;
        let got = 0;
        for (const [a, at] of Object.entries(r.ages)) if (at) { BORN.set(a, at); got++; }
        if (got) paintRows();
        if (tries > 0 && got < need.length) setTimeout(() => { if (id === reqId) askAges(tries - 1); }, 7000);
      };
      askAges(2);
      if (!state.q && state.offset === 0 && state.launchpad === "all") {
        // gated=1: the featured cards never show a coin Troya's own Gate blocks (the board below still lists every coin)
        const top = await api.get("market/robinhood?cat=all&sort=volume&dir=desc&limit=12&tradable=1&gated=1").catch(() => null);
        if (id !== reqId) return;
        const busy = (top?.tokens || []).filter((t) => t.priceUsd != null && !t.washVolume).sort((a, b) => (b.volume24hUsd || 0) - (a.volume24hUsd || 0));
        if (busy.length) paintTop(busy);
      }
      if (!topPainted) clear(topBox);   // no cards to show (a search or a launchpad from the link): drop the placeholders
      topBox.hidden = !!state.q || state.cat === "graduated"; topHead.hidden = topBox.hidden || !topPainted;
      const hiddenTotal = d.hiddenTotal;
      untradable.textContent = state.showAll ? "Hide coins Troya cannot route" : `Show coins Troya cannot route yet${hiddenTotal ? ` (${compact(hiddenTotal, 0)})` : ""}`;
      untradable.onclick = () => { state.showAll = !state.showAll; load(); };
      clear(notice, d.notice ? h("div", { class: "alert warn", style: { marginBottom: "10px" } }, d.notice) : d.stale ? h("div", { class: "alert warn", style: { marginBottom: "10px" } }, "The market source answered slowly; showing the last good copy.") : null);
      const from = d.total ? state.offset + 1 : 0, to = Math.min(d.total, state.offset + PAGE);
      clear(pager,
        h("button", { class: "btn sm", type: "button", disabled: state.offset === 0, onclick: () => { state.offset = Math.max(0, state.offset - PAGE); load(); scrollTo(0, 0); } }, "Previous"),
        h("span", {}, `${from.toLocaleString()}–${to.toLocaleString()} of ${Number(d.total).toLocaleString()}`),
        h("button", { class: "btn sm", type: "button", disabled: to >= d.total, onclick: () => { state.offset += PAGE; load(); scrollTo(0, 0); } }, "Next"));
      // how many coins carry a price read in the last 10 minutes (the old "updated just now" spoke for the board, not its rows)
      const freshLine = d.fresh10 != null && d.freshOf ? ` · ${Number(d.fresh10).toLocaleString()} of ${Number(d.freshOf).toLocaleString()} updated in the last 10 min.` : ` · ${updatedText(d.updatedAt)}.`;
      clear(foot,
        h("p", {}, state.q ? `${rows.length} result${rows.length === 1 ? "" : "s"} for "${state.q}"` : `${Number(d.counts?.all ?? d.total).toLocaleString()} coins on the board`, d.volume24hUsd ? ` · 24h volume across tracked pools ${usd(d.volume24hUsd, { compact: true })}` : "", freshLine),
        h("p", {}, "Prices from GeckoTerminal pools; a coin not refreshed for 5 minutes takes DexScreener's price, and Pons coins are priced on chain (the curve's reserves, or the Uniswap v4 pool after graduation). Market cap is price times supply; for Pons coins the supply is read on chain, after burns. Liquidity is the ETH, USDG or stock-token side of a coin's pools, the money a seller can take out; the pool total, which also counts the coin at its own price, is in the tooltip. Pools under $500 are left out, and a pool's volume above 300 times its liquidity, or above $50K a trade, is not counted. Many coins copy popular symbols: check the address on robinhoodchain.blockscout.com before you buy."));
    } catch (e) {
      if (id !== reqId) return;
      tbl.setRows([]);
      if (!topPainted) { clear(topBox); topHead.hidden = true; }
      clear(notice, h("div", { class: "alert error", style: { marginBottom: "10px" } }, `Could not load the Robinhood Chain market: ${e.message}`));
    }
  }
  async function loadGrad() {
    const id = ++reqId;
    if (!grad.loaded) gradTbl.setLoading(8);
    try {
      // the board's category counts too, so the other tabs keep their numbers while this one is open
      const [d, b] = await Promise.all([readGrad(), lastCatCounts ? null : api.get("market/robinhood?cat=picks&limit=1&tradable=1").catch(() => null)]);
      if (id !== reqId) return;
      if (b?.catCounts) paintCats(b.catCounts);
      if (b?.now) boardNow = b.now;
      grad.loaded = true;
      grad.data = d;
      grad.rows = (d.items || []).filter((x) => /^0x[0-9a-fA-F]{40}$/.test(String(x.token || "")) && Number.isFinite(x.at)).map((x) => ({
        ...x, address: x.token, launchpad: "pons", symbol: x.symbol || x.name || "?",
        curve: x.threshold > 0 && x.pair?.symbol ? `${x.threshold >= 100 ? Math.round(x.threshold).toLocaleString("en-US") : +x.threshold.toFixed(2)} ${x.pair.symbol}` : null,
      }));
      paintGrad();
      const notOn = grad.rows.filter((t) => !t.onBoard).length;
      clear(gradNotice, d.lastError ? h("div", { class: "alert warn", style: { marginBottom: "10px" } }, d.lastError) : d.coverage && !d.coverage.backfillDone ? h("div", { class: "alert warn", style: { marginBottom: "10px" } }, "Still reading back through the chain: older graduations are being added.") : null);
      clear(gradFoot,
        h("p", {}, `${grad.rows.length.toLocaleString()} Pons coin${grad.rows.length === 1 ? "" : "s"} graduated in the last ${d.windowDays || 7} days`, notOn ? ` · ${notOn} not on the board (no pool with $500+ of liquidity), shown without a price` : "", d.updatedAt ? ` · chain ${updatedText(d.updatedAt)}.` : "."),
        h("p", {}, "Read from Robinhood Chain: the Uniswap v4 PoolManager's Initialize event for a pool with the Pons hook, then the Pons factory confirms the coin graduated and that this pool is its own. The time is the block's own timestamp. Prices, liquidity and market cap are the board's (see the other tabs). Graduating is not a recommendation: open the coin and its Gate before you trade."));
    } catch (e) {
      if (id !== reqId) return;
      if (!grad.loaded) gradTbl.setRows([]);
      clear(gradNotice, h("div", { class: "alert error", style: { marginBottom: "10px" } }, `Could not load the graduated coins: ${e.message}`));
    }
  }
  function paintGrad() {
    const q = state.q.toLowerCase();
    const val = { at: (t) => t.at, threshold: (t) => t.threshold, change: (t) => t.change24h, volume: (t) => t.volume24hUsd, liquidity: (t) => t.realLiquidityUsd, mcap: (t) => t.mcapUsd }[grad.sort] || ((t) => t.at);
    const s = grad.dir === "asc" ? 1 : -1;
    const rows = grad.rows.filter((t) => !q || [t.symbol, t.name, t.address].some((v) => String(v || "").toLowerCase().includes(q)))
      .sort((a, b) => ((val(a) ?? -Infinity) - (val(b) ?? -Infinity)) * s || b.at - a.at);
    gradTbl.setRows(rows);
  }
  // when the tab opened from a link, bring it into view on a phone (the category row scrolls sideways)
  if (state.cat === "graduated") requestAnimationFrame(() => catBar.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "center" }));
  else readGrad().catch(() => {});
  search.addEventListener("input", debounce(() => { state.q = search.value.trim(); state.offset = 0; if (state.cat === "graduated" && grad.loaded) paintGrad(); else load(); }, 300));
  load();
  const t = setInterval(() => {
    if (document.hidden) return;
    if (state.cat === "graduated") load();
    else { if (state.offset === 0) load(); readGrad().catch(() => {}); }
  }, 45000);
  return () => clearInterval(t);
}

/* ---------------- Stocks ---------------- */
function stocksTab(box, go) {
  let data = [], q = "", sort = { key: "volume24hUsd", dir: "desc" }, limit = STEP;
  const search = h("input", { class: "input search", type: "search", placeholder: "Search stock (NVDA, TSLA, SPY…)", "aria-label": "Search stocks" });
  const note = h("div");
  const foot = h("div", { class: "mk-foot" });
  const more = moreBar(() => { limit += STEP; render(); });
  const tbl = table({
    sort, onSort: (k, d) => { sort = { key: k, dir: d }; render(); },
    onRow: (t) => go(`#/token/${t.address}`),
    href: (t) => `#/token/${t.address}`,
    emptyText: "No stock matches.",
    cols: [
      { key: "symbol", label: "Stock", align: "l", render: (t) => h("div", { class: "tok" }, tokenIcon(t), h("div", { style: { minWidth: 0 } }, h("b", {}, t.symbol, !t.tradable ? h("span", { class: "pad-tag warn", title: "No Uniswap pool Troya can route through yet." }, "not routed") : null), h("small", {}, h("span", { class: "tok-nm" }, t.name)))) },
      { key: "priceUsd", label: "Price", sort: true, render: (t) => priceCell(t.priceEth, t.priceUsd) },
      { key: "change24h", label: "24h", sort: true, render: (t) => pctEl(t.change24h) },
      { key: "volume24hUsd", label: "24h volume", sort: true, render: (t) => usd(t.volume24hUsd, { compact: true }), hide: NARROW },
      { key: "liquidityUsd", label: "Liquidity", sort: true, render: (t) => usd(t.liquidityUsd, { compact: true }), hide: NARROW },
      { ...buyCol, hide: NARROW },   // a phone has no room for it next to the price and the 24h pill; the coin page has Buy
    ],
  });
  clear(box, h("div", { class: "mk-filters" }, search), note, h("div", { class: "panel mk-panel" }, tbl), more, foot);
  function render() {
    const s = sort.dir === "asc" ? 1 : -1, k = sort.key;
    const rows = data.filter((t) => !q || t.symbol.toLowerCase().includes(q.toLowerCase()) || t.name.toLowerCase().includes(q.toLowerCase())).sort((a, b) => ((a[k] ?? -Infinity) - (b[k] ?? -Infinity)) * s);
    tbl.setRows(rows.slice(0, limit));
    more.paint(Math.min(limit, rows.length), rows.length);
  }
  async function load(first) {
    if (first) tbl.setLoading(12);
    try {
      const d = await api.get("market/stocks");
      data = d.stocks || [];
      render();
      const priced = data.filter((t) => t.priceUsd != null).length;
      clear(note, d.stale ? h("div", { class: "alert warn", style: { marginBottom: "10px" } }, "The price source answered slowly; showing the last good copy.") : null);
      clear(foot, h("p", {}, `${data.length} tokenized stocks and ETFs on Robinhood Chain, ${priced} with a live pool price · ${updatedText(d.updatedAt)}. Prices come from on-chain pools and can drift from the listed share price, especially outside US market hours.`));
    } catch (e) { tbl.setRows([]); clear(note, h("div", { class: "alert error" }, `Could not load the stock list: ${e.message}`)); }
  }
  search.addEventListener("input", debounce(() => { q = search.value.trim(); limit = STEP; render(); }, 150));
  load(true);
  const t = setInterval(() => { if (!document.hidden) load(); }, 120000);
  return () => clearInterval(t);
}

/* ---------------- Perps ---------------- */
// Perps read by what they are: "SK hynix" in bold, "SKHX · trade.xyz · up to 10x" under it (trade.xyz's "xyz:" prefix
// is an id, so no label shows it), on shelves: Crypto, Stocks, Indices, Commodities, FX. The shelf rides in the link.
function perpsTab(box, go, query) {
  const state = { q: "", cat: PERP_CATS.some(([k]) => k === query.cat) ? query.cat : "all", sort: "volumeUsd", dir: "desc", limit: STEP };
  let data = [];
  const search = h("input", { class: "input search", type: "search", placeholder: "Search market (BTC, NVIDIA, Gold…)", "aria-label": "Search perps" });
  const catSeg = seg(PERP_CATS.map(([value, label]) => ({ value, label })), state.cat, (v) => {
    state.cat = v; state.limit = STEP;
    history.replaceState(null, "", `#/market?tab=perps${v === "all" ? "" : `&cat=${v}`}`);
    render();
  }, "mk-pcat");
  const foot = h("div", { class: "mk-foot" });
  const more = moreBar(() => { state.limit += STEP; render(); });
  const link = (m) => `#/perps/${encodeURIComponent(m.coin)}`;
  const tbl = table({
    sort: { key: "volumeUsd", dir: "desc" },
    onSort: (k, d) => { state.sort = k; state.dir = d; render(); },
    onRow: (m) => go(link(m)),
    href: link,
    emptyText: "No market matches.",
    cols: [
      { key: "coin", label: "Market", align: "l", render: (m) => h("div", { class: "tok" }, coinIcon(m.coin), h("div", { style: { minWidth: 0 } }, h("b", {}, h("span", { class: "mk-nm" }, perpName(m))), h("small", {}, h("span", { class: "tok-nm" }, perpSub(m))))) },
      { key: "mark", label: "Mark", sort: true, render: (m) => perpPrice(m.mark) },
      { key: "change24h", label: "24h", sort: true, render: (m) => pctEl(m.change24h) },
      { key: "fundingHrPct", label: "Funding / hr", sort: true, render: (m) => h("span", { class: m.fundingHrPct > 0 ? "" : "down" }, fmtFunding(m.fundingHrPct)) },
      { key: "fundingApr", label: "Annualized", sort: true, render: (m) => h("span", { class: m.fundingApr < 0 ? "down" : "" }, fmtApr(m.fundingApr)), hide: NARROW },
      { key: "oiUsd", label: "Open interest", sort: true, render: (m) => usd(m.oiUsd, { compact: true }), hide: NARROW },
      { key: "volumeUsd", label: "24h volume", sort: true, render: (m) => usd(m.volumeUsd, { compact: true }) },
    ],
  });
  clear(box, h("div", { class: "mk-filters" }, search, catSeg), h("div", { class: "panel mk-panel" }, tbl), more, foot);
  // a search matches the name or the bare ticker ("hynix", "skhx", "xyz:skhx" all find SK hynix)
  const matches = (m, q) => !q || perpName(m).toLowerCase().includes(q) || perpTicker(m.coin).toLowerCase().includes(q.replace(/^[a-z0-9]+:/, ""));
  function render() {
    const q = state.q.toLowerCase();
    let rows = data.filter((m) => matches(m, q) && (state.cat === "all" || perpCategory(m) === state.cat));
    const k = state.sort, s = state.dir === "asc" ? 1 : -1;
    rows = rows.sort((a, b) => ((a[k] ?? -Infinity) > (b[k] ?? -Infinity) ? s : (a[k] ?? -Infinity) < (b[k] ?? -Infinity) ? -s : 0));
    tbl.setRows(rows.slice(0, state.limit));
    more.paint(Math.min(state.limit, rows.length), rows.length);
  }
  async function load(first) {
    if (first) tbl.setLoading(12);
    try {
      const d = await cached("market/hl", 8000);
      data = d.markets;
      render();
      clear(foot, h("p", {}, `${data.length} live perps from the Hyperliquid API · ${updatedText(d.updatedAt)}. Funding is the hourly rate; annualized assumes it stays the same, which it rarely does.`));
    } catch (e) { tbl.setRows([]); clear(foot, h("div", { class: "alert error" }, `Hyperliquid is unavailable: ${e.message}`)); }
  }
  search.addEventListener("input", debounce(() => { state.q = search.value.trim(); state.limit = STEP; render(); }, 150));
  load(true);
  const t = setInterval(() => { if (!document.hidden) load(); }, 15000);
  return () => clearInterval(t);
}

/* ---------------- Spot ---------------- */
// Unit's bridged assets on Hyperliquid spot, by their own name (the pair id "@142" is an internal index, not a name)
const UNIT = { UBTC: "BTC", UETH: "ETH", USOL: "SOL", UFART: "Fartcoin", UPUMP: "PUMP", UENA: "ENA", UXPL: "XPL", UZEC: "ZEC" };
// a row opens the Spot desk on that pair; the label ("HYPE/USDT0") picks one pair, the base ("HYPE") can name four
function spotTab(box, go) {
  let data = [], q = "", sort = { key: "volumeUsd", dir: "desc" }, limit = STEP;
  const search = h("input", { class: "input search", type: "search", placeholder: "Search pair (HYPE, PURR…)", "aria-label": "Search spot pairs" });
  const foot = h("div", { class: "mk-foot" });
  const more = moreBar(() => { limit += STEP; render(); });
  // only a pair the desk can trade (an asset id and a live mark) links there; any other would open the desk's default pair
  const link = (p) => (p.asset != null && p.mark > 0 ? `#/spot?pair=${encodeURIComponent(p.label || p.base)}` : null);
  const tbl = table({
    sort, onSort: (k, d) => { sort = { key: k, dir: d }; render(); }, emptyText: "No pair matches.",
    onRow: (p) => { const to = link(p); if (to) go(to); },
    href: link,
    cols: [
      { key: "label", label: "Pair", align: "l", render: (p) => h("div", { class: "tok" }, coinIcon(`${p.base}_spot`), h("div", {}, h("b", {}, p.label), UNIT[p.base] ? h("small", {}, `Unit · bridged ${UNIT[p.base]}`) : p.base === "HYPE" ? h("small", {}, "Hyperliquid") : null)) },
      { key: "mark", label: "Price", sort: true, render: (p) => perpPrice(p.mark) },
      { key: "change24h", label: "24h", sort: true, render: (p) => pctEl(p.change24h) },
      { key: "volumeUsd", label: "24h volume", sort: true, render: (p) => usd(p.volumeUsd, { compact: true }) },
      { key: "mcapUsd", label: "Mkt cap", sort: true, render: (p) => usd(p.mcapUsd, { compact: true }), hide: NARROW },
    ],
  });
  clear(box, h("div", { class: "mk-filters" }, search), h("div", { class: "panel mk-panel" }, tbl), more, foot);
  function render() {
    const s = sort.dir === "asc" ? 1 : -1, k = sort.key;
    const rows = data.filter((p) => !q || p.label.toLowerCase().includes(q.toLowerCase())).sort((a, b) => ((a[k] ?? -Infinity) - (b[k] ?? -Infinity)) * s);
    tbl.setRows(rows.slice(0, limit));
    more.paint(Math.min(limit, rows.length), rows.length);
  }
  async function load(first) {
    if (first) tbl.setLoading(12);
    try { const d = await api.get("market/hl/spot"); data = d.pairs.filter((p) => (p.volumeUsd || 0) > 0 || p.canonical); render(); clear(foot, h("p", {}, `${data.length} active spot pairs on Hyperliquid · ${updatedText(d.updatedAt)}.`)); }
    catch (e) { tbl.setRows([]); clear(foot, h("div", { class: "alert error" }, `Hyperliquid spot is unavailable: ${e.message}`)); }
  }
  search.addEventListener("input", debounce(() => { q = search.value.trim(); limit = STEP; render(); }, 150));
  load(true);
  const t = setInterval(() => { if (!document.hidden) load(); }, 30000);
  return () => clearInterval(t);
}
