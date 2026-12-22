// V11 F80 Laertes (#/laertes, #/laertes/<coin>): orders that wait for your price, from your own wallet: limit buy, take
// profit, stop loss, trailing stop and a bracket (take profit + stop loss, one cancels the other). Everything comes from
// server/laertes.mjs. This page never sends a transaction: a fired order becomes a proposal, and "Sign in my wallet" hands it
// to Swap, which quotes again and runs the Gate first. A stop loss here does not sell by itself; the page says so plainly.
import { h, clear, toast, ago } from "/agent/js/ui.js";
import { api } from "/agent/js/api.js";
import { wallet, signIn, openConnect, onWallet } from "/agent/js/wallet.js";

const KINDS = [["limitBuy", "Limit buy"], ["takeProfit", "Take profit"], ["stopLoss", "Stop loss"], ["trailing", "Trailing stop"], ["bracket", "Take profit + stop loss"]];
const ST = { open: ["Waiting", "up"], triggered: ["Reached", "warn"], blocked: ["Blocked", "down"], expired: ["Expired", ""], cancelled: ["Cancelled", ""] };
const PS = { pending: "waiting for your signature", submitted: "opened in Swap", done: "signed", rejected: "dismissed", expired: "not signed in time", failed: "failed" };
const px = (v) => (v == null || !Number.isFinite(Number(v)) ? "–" : Number(v) >= 1 ? `$${Number(v).toFixed(4)}` : `$${Number(v).toPrecision(4)}`);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const at = (ms) => new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const dist = (from, to) => (from && to ? `${to >= from ? "+" : ""}${(((to - from) / from) * 100).toFixed(1)}%` : "");

function css() {
  if (document.querySelector("style[data-laertes]")) return;
  document.head.append(h("style", { "data-laertes": "1" }, `
.lt-page { display: grid; gap: 16px; }
.lt-box { padding: 18px; }
.lt-box h3 { margin: 0 0 8px; font-size: 15px; }
.lt-warn { padding: 12px 14px; border-radius: 12px; border: 1px solid var(--line-2); border-left: 4px solid var(--warn); background: var(--bg-2); font-size: 13.5px; line-height: 1.5; margin: 10px 0 0; }
.lt-form { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; align-items: end; }
.lt-form label { display: grid; gap: 4px; align-content: end; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--faint); min-width: 0; }
.lt-form .wide { grid-column: span 3; }
.lt-form [hidden] { display: none; }
.lt-now { font-size: 13px; color: var(--muted); margin: 10px 0 0; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.lt-now button { font-size: 12px; }
.lt-sum { margin: 10px 0 0; font-size: 13.5px; color: var(--muted); }
.lt-go { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
.lt-list { display: grid; gap: 10px; }
.lt-o { padding: 12px 14px; border: 1px solid var(--line-2); border-radius: 12px; display: grid; gap: 8px; }
.lt-o-h { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.lt-o-h b { font-size: 14.5px; }
.lt-chip { font-size: 10.5px; letter-spacing: .06em; text-transform: uppercase; border: 1px solid var(--line-3); border-radius: 999px; padding: 1px 8px; color: var(--muted); white-space: nowrap; }
.lt-chip.up { color: var(--up); border-color: var(--up); } .lt-chip.warn { color: var(--warn); border-color: var(--warn); } .lt-chip.down { color: var(--down); border-color: var(--down); }
.lt-meta { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12.5px; color: var(--muted); }
.lt-acts { display: flex; gap: 8px; flex-wrap: wrap; margin-left: auto; }
.lt-rules { margin: 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13.5px; }
@media (max-width: 760px) { .lt-form { grid-template-columns: repeat(2, minmax(0, 1fr)); } .lt-form .wide { grid-column: span 2; } }`));
}

export async function mount(view, ctx = {}) {
  css();
  let alive = true, data = null, timer = 0, nowUsd = null, nowSym = null, priceSeq = 0;
  const intro = h("section", { class: "panel lt-box" },
    h("h3", {}, "Orders that wait for your price"),
    h("p", { class: "fine", style: { margin: 0 } }, "Set a limit buy, a take profit, a stop loss, a trailing stop or both sides at once. Troya watches the price every minute. When it is reached, the trade is checked on chain at your size, run through the Gate, and sent to your inbox and Telegram for you to sign in your own wallet."),
    h("p", { class: "lt-warn" }, h("b", {}, "Nothing here sells or buys by itself. "), "A stop loss reached while you are away is not sold until you sign it. Troya holds no key and pays no gas. If you need a sell that happens without you, this is not that tool."));
  const formBox = h("section", { class: "panel lt-box" });
  const listBox = h("section", { class: "panel lt-box" });
  const rulesBox = h("section", { class: "panel lt-box" }, h("h3", {}, "How Laertes works"),
    h("ul", { class: "lt-rules" },
      h("li", {}, "The price is read once a minute from the market board (DexScreener and Pons, at most 30 seconds old)."),
      h("li", {}, "When it crosses your price, the trade is quoted on chain at your size. It fires only if the price you would really get is past your price too, so a stale board never fires an order. That real price includes the coin's fees and taxes."),
      h("li", {}, "A buy the Gate fails is blocked, with the reason. A sell is only blocked when it cannot go through at all (no route, a failed simulation or a failed test sell)."),
      h("li", {}, "A fired buy or take profit can be signed for 30 minutes, a stop loss or trailing stop for 15. Sells use the share of the coin your wallet holds at that moment."),
      h("li", {}, "A trailing stop follows the highest price seen since you placed it and fires when the price falls your distance below it."),
      h("li", {}, "Link Telegram in Settings to get each order there as well as in your inbox.")));
  view.append(h("div", { class: "lt-page" }, intro, formBox, listBox, rulesBox));

  async function ensureSession() {
    if (wallet.session) return true;
    if (!wallet.address) { openConnect(); toast("Connect and sign in, then try again.", "", 4500); return false; }
    await signIn();
    return !!wallet.session;
  }

  /* ---------- the form ---------- */
  const coin = h("input", { class: "input", type: "text", placeholder: "0x… coin address", spellcheck: "false", value: /^0x[0-9a-fA-F]{40}$/.test(ctx.parts?.[0] || "") ? ctx.parts[0] : "" });
  const kind = h("select", { class: "input" }, ...KINDS.map(([v, l]) => h("option", { value: v }, l)));
  const amount = h("input", { class: "input", type: "number", min: "0", step: "any", value: "0.005" });
  const pct = h("select", { class: "input" }, ...[10, 25, 50, 100].map((v) => h("option", { value: String(v), selected: v === 50 }, `${v}%`)));
  const price = h("input", { class: "input", type: "number", min: "0", step: "any", placeholder: "USD" });
  const stop = h("input", { class: "input", type: "number", min: "0", step: "any", placeholder: "USD" });
  const trail = h("input", { class: "input", type: "number", min: "3", max: "50", step: "1", value: "20" });
  const days = h("select", { class: "input" }, h("option", { value: "1" }, "1 day"), h("option", { value: "7", selected: true }, "7 days"), h("option", { value: "30" }, "30 days"));
  const L = (text, el, cls) => h("label", cls ? { class: cls } : {}, text, el);
  const fAmount = L("Each buy (ETH)", amount), fPct = L("Sell share", pct), fPrice = L("Price (USD)", price), fStop = L("Stop price (USD)", stop), fTrail = L("Trail %", trail);
  const nowLine = h("div", { class: "lt-now" });
  const sum = h("p", { class: "lt-sum" });
  const go = h("button", { class: "btn primary", type: "button" }, "Place the order");
  const res = h("div", {});
  const priceLabel = () => ({ limitBuy: "Buy at or below (USD)", takeProfit: "Sell at or above (USD)", stopLoss: "Sell at or below (USD)", bracket: "Take profit at (USD)" }[kind.value] || "Price (USD)");
  function shape() {
    const k = kind.value;
    fAmount.hidden = k !== "limitBuy"; fPct.hidden = k === "limitBuy"; fPrice.hidden = k === "trailing"; fStop.hidden = k !== "bracket"; fTrail.hidden = k !== "trailing";
    fPrice.firstChild.textContent = priceLabel();
    paintNow(); paintSum();
  }
  function paintNow() {
    if (!nowUsd) { clear(nowLine, coin.value ? "Reading the price…" : ""); return; }
    const k = kind.value;
    const quick = k === "limitBuy" || k === "stopLoss" ? [-10, -25, -50] : k === "takeProfit" || k === "bracket" ? [25, 50, 100] : [];
    clear(nowLine, h("span", {}, `$${nowSym} now ${px(nowUsd)}`), ...quick.map((q) => h("button", { class: "btn ghost sm", type: "button", onclick: () => { price.value = String(+(nowUsd * (1 + q / 100)).toPrecision(4)); paintSum(); } }, `${q > 0 ? "+" : ""}${q}%`)),
      k === "bracket" ? h("button", { class: "btn ghost sm", type: "button", onclick: () => { stop.value = String(+(nowUsd * 0.75).toPrecision(4)); paintSum(); } }, "stop −25%") : null);
  }
  function paintSum() {
    const k = kind.value, p = Number(price.value), s = Number(stop.value);
    const sym = nowSym ? `$${nowSym}` : "the coin";
    sum.textContent = k === "limitBuy" ? (p ? `Buy ${amount.value} ETH of ${sym} when the price falls to ${px(p)}${nowUsd ? ` (${dist(nowUsd, p)} from now)` : ""}.` : "")
      : k === "takeProfit" ? (p ? `Sell ${pct.value}% of your ${sym} when the price rises to ${px(p)}${nowUsd ? ` (${dist(nowUsd, p)})` : ""}.` : "")
      : k === "stopLoss" ? (p ? `Sell ${pct.value}% of your ${sym} when the price falls to ${px(p)}${nowUsd ? ` (${dist(nowUsd, p)})` : ""}. You still sign it.` : "")
      : k === "trailing" ? `Sell ${pct.value}% of your ${sym} when the price falls ${trail.value}% below the highest price seen from now on. You still sign it.`
      : p && s ? `Sell ${pct.value}% of your ${sym} at ${px(p)} or at ${px(s)}, whichever comes first; the other side is then cancelled.` : "";
  }
  async function readPrice() {
    const a = coin.value.trim(), my = ++priceSeq;
    nowUsd = null; nowSym = null;
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) { paintNow(); paintSum(); return; }
    paintNow();
    try {
      const r = await api.get(`/api/market/robinhood/token?address=${a}`);
      if (my !== priceSeq || !alive) return;
      nowUsd = Number(r?.token?.priceUsd) || null; nowSym = r?.token?.symbol || null;
      if (!nowUsd) clear(nowLine, "No price for this coin right now.");
      else paintNow();
    } catch (e) { if (my === priceSeq) clear(nowLine, e.message); }
    paintSum();
  }
  coin.addEventListener("change", readPrice); coin.addEventListener("paste", () => setTimeout(readPrice, 0));
  kind.addEventListener("change", shape);
  for (const el of [amount, pct, price, stop, trail]) el.addEventListener("input", paintSum);
  go.addEventListener("click", async () => {
    if (!(await ensureSession())) return;
    go.disabled = true; go.textContent = "Checking…"; clear(res);
    try {
      const r = await api.post("/api/laertes", { token: coin.value.trim(), kind: kind.value, amount: amount.value, sellPct: Number(pct.value), price: price.value, stopPrice: stop.value, trailPct: Number(trail.value), days: Number(days.value) });
      clear(res, h("p", { class: "fine" }, `Placed: ${r.orders.map((o) => o.name.toLowerCase()).join(" and ")} on $${r.orders[0].symbol}, price now ${px(r.priceUsd)}.`));
      toast("Laertes: order placed", "ok");
      load();
    } catch (e) { toast(e.message, "error"); }
    finally { go.disabled = false; go.textContent = "Place the order"; }
  });
  clear(formBox, h("h3", {}, "New order"),
    h("div", { class: "lt-form" }, L("Coin", coin, "wide"), L("Order", kind), fAmount, fPct, fPrice, fStop, fTrail, L("Waits for", days)),
    nowLine, sum, h("div", { class: "lt-go" }, go, h("span", { class: "fine" }, "Placing an order asks for nothing in your wallet.")), res);
  shape();
  if (coin.value) readPrice();

  /* ---------- my orders ---------- */
  function sign(o) {
    const sellIt = o.side === "sell";
    api.post("/api/inbox/proposal-done", { id: o.fire.proposalId, status: "submitted", note: "Opened in Swap from Laertes" }).catch(() => {});
    // a sell's amount is the share of the balance read when the order fired (fire.amountIn)
    const amt = o.fire.amountIn || (sellIt ? "" : String(o.amount));
    const q = new URLSearchParams(sellIt ? { in: o.token, out: "eth" } : { in: "eth", out: o.token });
    if (amt) q.set("amount", amt);
    q.set("proposal", o.fire.proposalId);
    (ctx.go || ((x) => { location.hash = x; }))(`#/swap?${q}`);
  }
  function orderCard(o) {
    const [label, cls] = ST[o.status] || [o.status, ""];
    const target = o.kind === "trailing" ? `${o.trailPct}% below the high (now stop ${px(o.stopUsd)}, high ${px(o.peakUsd)})` : px(o.triggerUsd);
    const what = o.side === "buy" ? `buy ${o.amount} ETH` : `sell ${o.sellPct}%`;
    const ps = o.fire?.proposal?.status;
    const acts = [];
    if (o.status === "open") acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: async (e) => { e.currentTarget.disabled = true; try { await api.post(`/api/laertes/${o.id}`, { action: "cancel" }); load(); } catch (er) { toast(er.message, "error"); } } }, "Cancel"));
    if (o.status === "triggered" && ps === "pending") acts.push(h("button", { class: "btn primary sm", type: "button", onclick: () => sign(o) }, "Sign in my wallet"));
    return h("article", { class: "lt-o" },
      h("div", { class: "lt-o-h" }, h("b", {}, h("a", { class: "link", href: `#/gate/${o.token}` }, `$${o.symbol}`)), h("span", { class: `lt-chip ${cls}` }, label),
        h("span", {}, `${o.name}: ${what} at ${target}`), o.group ? h("span", { class: "lt-chip" }, "bracket") : null, h("div", { class: "lt-acts" }, ...acts)),
      h("div", { class: "lt-meta" },
        o.status === "open" && o.lastUsd ? h("span", {}, `price ${px(o.lastUsd)}${o.triggerUsd ? ` · ${dist(o.lastUsd, o.triggerUsd)} to go` : ""}`) : null,
        o.fire ? h("span", {}, `reached ${at(o.fire.at)} at about ${px(o.fire.effUsd)}${ps ? `: ${PS[ps] || ps}` : ""}`) : null,
        o.fire?.proposal?.hash ? h("a", { class: "link", href: `https://robinhoodchain.blockscout.com/tx/${o.fire.proposal.hash}`, target: "_blank", rel: "noopener" }, "transaction") : null,
        o.why ? h("span", {}, o.why) : null, o.fire?.caution ? h("span", {}, o.fire.caution) : null,
        o.status === "open" ? h("span", {}, `waits until ${at(o.expiresAt)}`) : null, h("span", {}, `placed ${ago(o.createdAt)}`), h("span", { class: "fine" }, short(o.token))));
  }
  function paintList() {
    if (!wallet.address || !wallet.session) {
      clear(listBox, h("h3", {}, "Your orders"), h("p", { class: "fine" }, "Sign in with your wallet to see and place orders."),
        h("button", { class: "btn primary sm", type: "button", onclick: async () => { try { if (await ensureSession()) load(); } catch (e) { toast(e.message, "error"); } } }, wallet.address ? "Sign in" : "Connect wallet"));
      return;
    }
    if (!data) { clear(listBox, h("h3", {}, "Your orders"), h("p", { class: "fine" }, "Loading…")); return; }
    clear(listBox, h("h3", {}, "Your orders"), data.orders.length ? h("div", { class: "lt-list" }, ...data.orders.map(orderCard)) : h("p", { class: "fine" }, "No order yet. Place one above."));
  }
  async function load() {
    if (!wallet.session) { data = null; paintList(); return; }
    try { const d = await api.get("/api/laertes"); if (alive) { data = d; paintList(); } }
    catch (e) { if (alive) clear(listBox, h("h3", {}, "Your orders"), h("p", { class: "fine" }, e.message)); }
  }
  const off = onWallet(() => { if (alive) load(); });
  paintList();
  timer = setInterval(() => { if (alive && wallet.session && !document.hidden) load(); }, 30_000);
  return () => { alive = false; clearInterval(timer); off?.(); };
}
