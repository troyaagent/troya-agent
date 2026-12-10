// Dev Radar (#/devradar and #/devradar/<address>): the devs behind Pons coins on Robinhood Chain, grouped by the wallet that
// funds their deployer wallets. Layer 1 is proven (launches, funders, what the dev did with each coin, all read from the
// chain). Layer 2 is a prediction: a known dev's funding wallet sends ETH to a fresh wallet, and the radar marks it PROVEN
// when that wallet launches a coin, or expired after 72 hours. The hit rate is shown as it is, never edited.
// Everything comes from GET /api/devradar and GET /api/devradar/:address (server/devradar.mjs). Reads only, not advice.
import { h, clear, toast, ago, usd } from "/agent/js/ui.js";
import { api } from "/agent/js/api.js";

const ADDR = /0x[0-9a-fA-F]{40}/;
const EXPLORER = "https://robinhoodchain.blockscout.com";
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const when = (ms) => (ms ? `${new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}, ${new Date(ms).toISOString().slice(11, 16)} UTC` : "–");
const dur = (ms) => { if (ms == null || ms < 0) return "–"; const m = Math.round(ms / 60000); return m < 90 ? `${m} min` : m < 48 * 60 ? `${(m / 60).toFixed(1)} h` : `${Math.round(m / 1440)} d`; };
const addrLink = (a, label) => h("a", { class: "link mono", href: `${EXPLORER}/address/${a}`, target: "_blank", rel: "noopener", title: a }, label || short(a));
const txLink = (t, label) => h("a", { class: "link", href: `${EXPLORER}/tx/${t}`, target: "_blank", rel: "noopener" }, label);
const LABEL = { "launch contract": ["Launch contract", "dr-mid"], builder: ["Builder", "dr-good"], dumper: ["Dumper", "dr-bad"], mixed: ["Mixed", "dr-mid"], "one launch": ["One launch", "dr-mid"], new: ["Not read yet", "dr-mid"] };
const STATUS = { dumped: ["sold its buy within 1 h", "dr-bad"], "sold-day1": ["sold out on day one", "dr-bad"], held: ["held its buy", "dr-good"], burned: ["burned its buy", "dr-good"], "no-buy": ["did not buy", "dr-mid"] };
const tag = (pair) => h("span", { class: `dr-tag ${pair[1]}` }, pair[0]);

// a dev's coins: the newest 10, the rest one tap away (a 40-row table is a long scroll on a phone)
function coinTable(coins) {
  const FIRST = 10;
  const row = (x, i) => h("tr", i >= FIRST ? { class: "dr-more" } : {},
    h("td", {}, h("a", { class: "link", href: `#/token/${x.token}` }, x.symbol ? `$${x.symbol}` : short(x.token)), x.graduated ? h("span", { class: "dr-tag dr-good", style: { marginLeft: "6px" } }, "graduated") : x.v3 ? h("span", { class: "dr-tag dr-mid", style: { marginLeft: "6px" }, title: "Pons v3: opens straight in a pool, so there is no curve to graduate from" }, "instant pool") : null),
    h("td", {}, when(x.at)),
    h("td", {}, addrLink(x.dev)),
    h("td", {}, x.status ? tag(STATUS[x.status] || [x.status, "dr-mid"]) : h("span", { class: "fine" }, x.young ? "under a day old" : "not read yet")),
    h("td", { class: "r" }, x.mcapUsd != null ? usd(x.mcapUsd, { compact: true }) : "–"),
    h("td", {}, h("div", { style: { display: "flex", gap: "10px" } }, addrLink(x.token, "contract"), x.outTx ? txLink(x.outTx, "dev's sale") : null, h("a", { class: "link", href: `#/gate/${x.token}` }, "Gate"))));
  const wrap = h("div", { class: `dr-scroll${coins.length > FIRST ? " dr-folded" : ""}` }, h("table", { class: "dr-table" },
    h("thead", {}, h("tr", {}, h("th", {}, "Coin"), h("th", {}, "Launched"), h("th", {}, "Deployer"), h("th", {}, "What the dev did"), h("th", { class: "r" }, "Mcap now"), h("th", {}, "Proof"))),
    h("tbody", {}, coins.map(row))));
  if (coins.length <= FIRST) return wrap;
  const more = h("button", { class: "btn sm", type: "button" }, `Show all ${coins.length}`);
  more.addEventListener("click", () => { const folded = wrap.classList.toggle("dr-folded"); more.textContent = folded ? `Show all ${coins.length}` : "Show fewer"; });
  return h("div", {}, wrap, h("div", { style: { marginTop: "8px" } }, more));
}

function css() {
  if (document.querySelector("style[data-devradar]")) return;
  document.head.append(h("style", { "data-devradar": "1" }, `
.dr-page { display: grid; gap: 16px; }
.dr-box { padding: 18px; min-width: 0; }
.dr-box h3 { margin: 0 0 6px; font-size: 15px; }
.dr-form { display: grid; grid-template-columns: 1fr auto; gap: 8px; }
.dr-kpis { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; }
.dr-kpis div { border: 1px solid var(--line-2); border-radius: 10px; padding: 10px 12px; background: var(--bg-2); min-width: 0; }
.dr-kpis small { display: block; font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--faint); }
.dr-kpis b { display: block; font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 2px; }
.dr-kpis span { display: block; font-size: 11.5px; color: var(--muted); }
.dr-two { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.dr-scroll { overflow-x: auto; }
.dr-table { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.dr-table th { text-align: left; font-weight: 500; color: var(--faint); font-size: 11px; letter-spacing: .05em; text-transform: uppercase; padding: 6px 8px; border-bottom: 1px solid var(--line-2); white-space: nowrap; }
.dr-table td { padding: 7px 8px; border-bottom: 1px solid var(--line-2); vertical-align: top; white-space: nowrap; }
.dr-table .r { text-align: right; }
.dr-table tr.dr-click { cursor: pointer; }
.dr-table tr.dr-click:hover td { background: var(--bg-2); }
.dr-tag { display: inline-block; font-size: 10.5px; letter-spacing: .06em; text-transform: uppercase; border: 1px solid var(--line-3); border-radius: 999px; padding: 1px 8px; white-space: nowrap; }
.dr-good { color: var(--up); border-color: var(--up); } .dr-bad { color: var(--down); border-color: var(--down); } .dr-mid { color: var(--muted); }
.dr-card { border-top: 1px solid var(--line-2); padding-top: 14px; min-width: 0; }
.dr-sc { text-align: right; }
.dr-score { font-size: 28px; font-weight: 600; font-variant-numeric: tabular-nums; }
.dr-head { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; justify-content: space-between; }
.dr-head .dr-who { display: grid; gap: 2px; }
.dr-facts { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12.5px; color: var(--muted); margin: 10px 0; }
.dr-facts b { color: var(--fg); font-weight: 600; }
.dr-wait { display: flex; gap: 10px; align-items: center; color: var(--muted); font-size: 13.5px; padding: 10px 0; }
.dr-spin { width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--line-3); border-top-color: var(--fg); animation: drspin 0.9s linear infinite; }
@keyframes drspin { to { transform: rotate(360deg); } }
.dr-note { font-size: 12.5px; color: var(--muted); line-height: 1.55; margin: 10px 0 0; }
.dr-how { margin: 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13px; color: var(--muted); line-height: 1.5; }
.dr-empty { font-size: 13px; color: var(--muted); padding: 8px 0; }
.dr-folded .dr-more { display: none; }
.dr-bt { font-size: 12.5px; color: var(--muted); line-height: 1.5; border: 1px solid var(--line-2); border-radius: 10px; background: var(--bg-2); padding: 10px 12px; margin: 8px 0 12px; }
.dr-bt:empty { display: none; }
.dr-act { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; margin: 4px 0 12px; }
.dr-wallets { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; }
@media (max-width: 900px) { .dr-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); } .dr-two { grid-template-columns: 1fr; } }
@media (max-width: 560px) { .dr-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } .dr-form { grid-template-columns: 1fr; } .dr-box { padding: 14px; } .dr-sc { text-align: left; display: flex; gap: 8px; align-items: baseline; } }`));
}

export async function mount(view, ctx = {}) {
  css();
  let alive = true, seq = 0, timer = null;
  const input = h("input", { class: "input", placeholder: "A coin, a deployer wallet or the wallet that funds them (0x…)", spellcheck: "false", autocomplete: "off" });
  const go = h("button", { class: "btn primary", type: "button" }, "Read the dev");
  const cardBox = h("div", { "aria-live": "polite" });
  const kpis = h("div", { class: "dr-kpis" });
  const predBox = h("div"), provenBox = h("div"), buildBox = h("div"), dumpBox = h("div");
  const stamp = h("p", { class: "fine" });
  const btBox = h("div", { class: "dr-bt" });

  const open = (a) => { input.value = a; run(a); window.scrollTo({ top: 0, behavior: "smooth" }); };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") run(input.value); });
  input.addEventListener("paste", () => setTimeout(() => { if (ADDR.test(input.value)) run(input.value); }, 0));
  go.addEventListener("click", () => run(input.value));

  async function run(raw) {
    const a = ADDR.exec(String(raw || "").trim())?.[0];
    if (!a) { toast("Paste a coin or wallet address (0x + 40 characters).", "error"); input.focus(); return; }
    const id = ++seq;
    input.value = a;
    if (location.hash !== `#/devradar/${a}`) history.replaceState(null, "", `#/devradar/${a}`);
    clear(cardBox, h("div", { class: "dr-wait" }, h("span", { class: "dr-spin" }), h("span", {}, "Reading this dev's launches, the wallet that funded them and what the dev did with each coin…")));
    go.disabled = true;
    try {
      const c = await api.get(`/api/devradar/${a}`);
      if (!alive || id !== seq) return;
      renderCard(c);
    } catch (e) {
      if (!alive || id !== seq) return;
      clear(cardBox, h("div", { class: "dk-empty" }, h("b", {}, "Dev Radar could not read this address right now."), h("p", {}, e.message)));
    } finally { go.disabled = false; }
  }

  function renderCard(c) {
    if (!c.found) { clear(cardBox, h("div", { class: "dk-empty" }, h("b", {}, "No Pons launch found."), h("p", {}, c.note || "This address has not launched a Pons coin in the radar's window."))); return; }
    const k = c.counts || {};
    const coinsRead = k.read || 0;
    const L = LABEL[c.label] || LABEL.new;
    const preds = c.predictions || [];
    clear(cardBox, h("div", { class: "dr-card" },
      h("div", { class: "dr-head" },
        h("div", { class: "dr-who" },
          h("span", { class: "fine" }, c.hub ? "Dev group: the wallet that funds its deployers" : "Dev wallet"),
          h("b", {}, addrLink(c.key, c.key)),
          h("div", {}, tag(L))),
        h("div", { class: "dr-sc" }, h("div", { class: "dr-score" }, c.score == null ? "–" : String(c.score)), h("span", { class: "fine" }, "track record, 0–100"))),
      c.tool ? h("p", { class: "dr-note", style: { marginTop: 0 } }, `This deployer is a contract${c.toolName ? ` (${c.toolName})` : ""}: a launch tool or agent vault that other wallets use to create coins. It is not one person, so it gets no track record and stays off the boards and the radar.`) : null,
      !c.tool && c.smartWallet ? h("p", { class: "fine", style: { marginTop: 0 } }, "Smart wallet (EIP-7702): a person's own address with wallet code on it, counted as a person.") : null,
      h("div", { class: "dr-facts" },
        h("span", {}, h("b", {}, String(k.total || 0)), ` coin${k.total === 1 ? "" : "s"} launched`),
        h("span", {}, h("b", {}, String(k.grads || 0)), k.shown && k.shown < k.total ? ` graduated (counts from the newest ${k.shown})` : " graduated"),
        h("span", {}, h("b", {}, String(k.dumped || 0)), " dev sold within 1 h"),
        h("span", {}, h("b", {}, String(k.sold || 0)), " dev sold on day one"),
        k.alive ? h("span", {}, h("b", {}, String(k.alive)), " still trade at $10K+") : null,
        h("span", {}, h("b", {}, String(k.held || 0)), " dev held"),
        h("span", {}, h("b", {}, String(k.burned || 0)), " dev burned"),
        coinsRead < (k.shown || k.total || 0) ? h("span", {}, `${coinsRead} of ${k.shown || k.total} read so far`) : null,
        c.firstAt ? h("span", {}, `active ${when(c.firstAt).split(",")[0]} to ${when(c.lastAt).split(",")[0]}`) : null),
      h("div", { class: "dr-act" },
        h("a", { class: "btn sm primary", href: `https://t.me/TrojanTroya_bot?start=dev_${c.key}`, target: "_blank", rel: "noopener" }, "Follow on Telegram"),
        h("span", { class: "fine" }, "A private note from the Troya bot when this dev funds a fresh wallet, launches, sells, burns or moves liquidity.")),
      (c.wallets || []).length > 1 ? h("div", {}, h("p", { class: "fine", style: { margin: "0 0 4px" } }, `${c.wallets.length} deployer wallets funded by this wallet:`), h("div", { class: "dr-wallets" }, c.wallets.slice(0, 24).map((w) => addrLink(w)))) : null,
      c.hubFunding?.tx ? h("p", { class: "fine" }, "This wallet's own first ETH: ", c.hubFunding.funder ? addrLink(c.hubFunding.funder) : "a contract", " · ", txLink(c.hubFunding.tx, "transaction")) : null,
      h("h3", { style: { marginTop: "14px" } }, k.shown && k.shown < k.total ? `The newest ${k.shown} of ${k.total} coins` : "Every coin, newest first"),
      coinTable(c.coins || []),
      preds.length ? h("div", {}, h("h3", { style: { marginTop: "14px" } }, "Radar calls on this dev"), predTable(preds, { group: false })) : null,
      h("p", { class: "dr-note" }, "Track record: 50 to start; most for coins that graduated (Pons v2 curve coins; v3 coins open in a pool, so no graduation credit) or still trade at $10K or more, a little for coins the dev held or burned, less for coins the dev sold early. Builder needs at least one coin that graduated or still trades. A dev group is every deployer wallet funded by the same personal wallet; exchanges and bridges are never treated as a person. Read from Robinhood Chain, not advice.")));
  }

  // the dev's track record beside each call: who launches is half the story, what that dev did with its last coins is the rest
  function recLine(r) {
    if (!r) return null;
    const label = r.label === "launch contract" ? "launch contract" : r.label;
    const parts = [label];
    if (r.read) parts.push(`sold early ${r.soldEarly}/${r.read}`);
    if (r.grads) parts.push(`${r.grads} graduated`);
    const cls = r.label === "builder" ? "dr-good" : r.label === "dumper" ? "dr-bad" : "dr-mid";
    return h("div", { class: `fine ${cls}`, style: { border: 0, padding: 0 }, title: "This dev's own coins: how many it sold within the first hour or day, and how many graduated" }, parts.join(" · "));
  }
  function predTable(rows, { group = true, proven = false } = {}) {
    if (!rows.length) return h("p", { class: "dr-empty" }, proven ? "None proven yet. A call turns proven only when the dev actually launches a coin." : "No open calls right now. The radar reads known devs' wallets every few minutes.");
    const KIND = { topup: ["Top-up", "dr-good"], cashout: ["Cash-out", "dr-good"], fresh: ["Fresh wallet", "dr-mid"] };
    return h("div", { class: "dr-scroll" }, h("table", { class: "dr-table" },
      h("thead", {}, h("tr", {}, group ? h("th", {}, "Known dev") : null, h("th", {}, "Signal"), h("th", {}, "ETH"), h("th", {}, "Wallet"), h("th", {}, "When"),
        h("th", { class: "r" }, proven ? "Launched after" : "Odds"), h("th", {}, proven ? "Coin" : "Status"))),
      h("tbody", {}, rows.map((p) => {
        const top = p.kind === "topup", cash = p.kind === "cashout", inn = top || cash;
        return h("tr", group ? { class: "dr-click", onclick: (e) => { if (!e.target.closest("a")) open(p.group); } } : {},
          group ? h("td", {}, h("a", { class: "link mono", href: `#/devradar/${p.group}`, onclick: (e) => { e.preventDefault(); open(p.group); } }, short(p.group)), recLine(p.dev)) : null,
          h("td", {}, tag(KIND[KIND[p.kind] ? p.kind : "fresh"]), top && p.idleH != null ? h("div", { class: "fine" }, `after ${p.idleH} h idle`) : cash && p.sinceH != null ? h("div", { class: "fine" }, `own sale, ${p.sinceH} h after its last launch`) : null),
          h("td", {}, top ? `+${p.eth} in` : cash ? `+${p.eth} back` : `${p.eth} out`),
          h("td", {}, addrLink(p.to), " ", txLink(p.id, "tx")),
          h("td", {}, `${ago(p.at)} ago`),
          h("td", { class: "r" }, proven ? dur((p.provenAt || 0) - p.at) : inn ? `${p.conf}% in 24 h` : `${p.conf}%`),
          h("td", {}, proven && p.coin ? h("a", { class: "link", href: `#/token/${p.coin}` }, short(p.coin)) : tag(p.status === "proven" ? ["Proven", "dr-good"] : p.status === "expired" ? ["Expired", "dr-mid"] : ["Watching", "dr-mid"])));
      }))));
  }

  function boardTable(rows, empty) {
    if (!rows.length) return h("p", { class: "dr-empty" }, empty);
    return h("div", { class: "dr-scroll" }, h("table", { class: "dr-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "Dev"), h("th", { class: "r" }, "Score"), h("th", { class: "r" }, "Coins"), h("th", { class: "r" }, "Grad."), h("th", { class: "r" }, "Sold early"), h("th", {}, "Last launch"))),
      h("tbody", {}, rows.map((r) => h("tr", { class: "dr-click", onclick: () => open(r.key) },
        h("td", {}, h("span", { class: "mono" }, short(r.key)), r.wallets > 1 ? h("span", { class: "fine" }, ` · ${r.wallets} wallets`) : null),
        h("td", { class: "r" }, h("b", {}, String(r.score))),
        h("td", { class: "r" }, String(r.counts.total)),
        h("td", { class: "r" }, String(r.counts.grads)),
        h("td", { class: "r" }, String(r.counts.dumped + r.counts.sold)),
        h("td", {}, r.lastAt ? `${ago(r.lastAt)} ago` : "–"))))));
  }

  async function overview() {
    let d;
    try { d = await api.get("/api/devradar"); } catch (e) { if (alive) clear(kpis, h("p", { class: "fine" }, `The radar could not be read right now: ${e.message}`)); return; }
    if (!alive) return;
    const A = d.accuracy || {}, I = d.indexed || {};
    const kpi = (label, value, sub) => h("div", {}, h("small", {}, label), h("b", {}, value), h("span", {}, sub));
    clear(kpis,
      kpi("Launches read", (I.launches || 0).toLocaleString("en-US"), `last ${I.days || 30} days`),
      kpi("Repeat devs", (I.repeatDevs || 0).toLocaleString("en-US"), "2 or more coins"),
      kpi("Watching now", String(A.open || 0), `open calls · top-up ${A.topup?.open ?? 0} · cash-out ${A.cashout?.open ?? 0} · fresh ${A.fresh?.open ?? 0}`),
      kpi("Proven", String(A.proven || 0), "called, then launched"),
      kpi("Hit rate", A.hitRate == null ? "–" : `${A.hitRate}%`, `fresh ${A.fresh?.hitRate ?? "–"}% · cash-out ${A.cashout?.hitRate ?? "–"}%${A.cashout && A.cashout.proven + A.cashout.expired ? ` (${A.cashout.proven} of ${A.cashout.proven + A.cashout.expired})` : ""} · top-up read at once ${A.topupLive?.hitRate ?? "–"}%${A.topupLive ? ` (${A.topupLive.proven} of ${A.topupLive.proven + A.topupLive.expired})` : ""}, read late on day one ${A.topupLate?.hitRate ?? "–"}% · ${A.proven || 0} proven, ${A.expired || 0} expired${A.late ? `, ${A.late} seen too late` : ""}`),
      kpi("Caught", A.caught == null ? "–" : `${A.caught}%`, `of watched devs' (2+ coins before) first coin after 12 h quiet (${A.caughtProven ?? "–"} called in time, ${A.unseen || 0} missed)`));
    const B = d.backtest, C = d.backtestCashout;
    if (B) clear(btBox, h("b", {}, `Backtest (${B.window} to ${B.at}, ${B.devs} ${B.byBusy ? "repeat devs, busy and occasional" : "most active devs"}): `), `after ${B.topups} top-ups like this, a launch followed within 6 h ${B.within6h}% of the time and within 24 h ${B.within24h}%${B.medianLeadH != null ? ` (median ${B.medianLeadH} h after the top-up)` : ""}. ${B.byBusy?.busy?.topups && B.byBusy?.occasional?.topups ? ` Split by how busy the dev was (coins launched before the top-up): ${B.busyCoins || 5} or more coins, ${B.byBusy.busy.within24h}% within 24 h (${B.byBusy.busy.topups} top-ups); fewer, ${B.byBusy.occasional.within24h}% (${B.byBusy.occasional.topups}). Each call shows the rate of its own group.` : ""} At a random moment the same devs launched within 6 h ${B.base6h}% and within 24 h ${B.base24h}% of the time. Recomputed daily from the chain.${C ? ` Cash-outs (${C.window} to ${C.at}, ${C.devs} repeat devs): after ${C.cashouts} times a dev took ${C.minEth} ETH or more back from its own sale or fee claim within 48 h of its last launch, a launch followed within 6 h ${C.within6h}% and within 24 h ${C.within24h}% of the time; at random moments in the same 48 h after a launch, ${C.base6h}% and ${C.base24h}%.` : ""} Past patterns, not a promise.`);
    clear(predBox, predTable(d.predictions || []));
    clear(provenBox, predTable(d.proven || [], { proven: true }));
    clear(buildBox, boardTable(d.builders || [], "No dev has earned Builder yet in this window: it takes a track record of 70 or more and at least one coin that graduated or still trades at $10K or more."));
    clear(dumpBox, boardTable(d.dumpers || [], "Still reading. Devs appear here once 2 or more of their coins are read."));
    stamp.textContent = d.updatedAt ? `Radar last ran ${ago(d.updatedAt)} ago · this page refreshes every minute.` : "The radar is reading its first pass.";
  }

  clear(view, h("div", { class: "dk dr-page" },
    h("header", { class: "dk-pagehead" },
      h("p", { class: "dk-eyebrow" }, "Discover · Dev Radar"),
      h("h1", {}, "Know the dev ", h("em", {}, "before"), " the coin."),
      h("p", { class: "dk-sub" }, "Every Pons launch on Robinhood Chain, grouped by the wallet that funds the deployer. See what each dev did with past coins, and get a call when a known dev is topped up, cashes out of its last coin or funds a fresh wallet: when the dev launches, the call is marked proven. The hit rate is shown as it is.")),
    h("section", { class: "panel dr-box" }, h("div", { class: "dr-form" }, input, go), h("div", { style: { marginTop: "14px" } }, cardBox)),
    kpis,
    h("section", { class: "panel dr-box" }, h("h3", {}, "Live calls"),
      h("p", { class: "fine" }, h("b", {}, "Top-up: "), "a dev with 2 or more coins receives ETH from another wallet after 12 hours without a launch (watched for 24 hours). ", h("b", {}, "Fresh wallet: "), "that dev sends ETH to a wallet that has never sent a transaction (watched for 72 hours)."),
      btBox, predBox),
    h("section", { class: "panel dr-box" }, h("h3", {}, "Proven: called, then launched"), provenBox),
    h("div", { class: "dr-two" },
      h("section", { class: "panel dr-box" }, h("h3", {}, "Builders"), h("p", { class: "fine" }, "Highest track record: coins that graduated or still trade at $10K or more."), buildBox),
      h("section", { class: "panel dr-box" }, h("h3", {}, "Sold early"), h("p", { class: "fine" }, "Lowest track record: devs who sold their buy within the first hour or day."), dumpBox)),
    h("section", { class: "panel dr-box" }, h("h3", {}, "How Dev Radar reads"),
      h("ol", { class: "dr-how" },
        h("li", {}, "Proven layer: every launch on the Pons factory, the wallet that sent the deployer its first ETH, and what the deployer did with its own buy in the first day. Each fact links to its transaction."),
        h("li", {}, "Calls: the radar reads the wallets of devs with 2 or more coins every few minutes. ETH in from another wallet after 12 quiet hours is a top-up call (24 hours); ETH back from the dev's own sale or fee claim within 48 hours of its last launch is a cash-out call (24 hours); ETH out to a brand-new wallet is a fresh-wallet call (72 hours). A call turns proven only when the dev launches; otherwise it expires. Each kind's hit rate is shown as it is."),
        h("li", {}, "Exchanges, bridges and other busy wallets (over 3,000 transactions) are never treated as a person, so their customers are never grouped together."),
        h("li", {}, "No names or personal details: only wallets and what they did on-chain.")),
      stamp)));

  overview();
  timer = setInterval(() => { if (alive && document.visibilityState === "visible") overview(); }, 60_000);
  const start = ctx.parts?.[0] || ctx.query?.address || "";
  if (ADDR.test(start)) run(start);
  return () => { alive = false; clearInterval(timer); };
}
