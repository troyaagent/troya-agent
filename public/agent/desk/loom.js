// V11 F79 Loom (#/loom, #/loom/<coin>): scheduled buys from your own wallet, with the Gate run again before every one.
// Everything comes from server/loom.mjs (GET/POST /api/loom, POST /api/loom/:id). This page never sends a transaction:
// a passed turn becomes a proposal, and "Sign in my wallet" hands it to Swap, which quotes again and runs the Gate first.
import { h, clear, toast, ago } from "/agent/js/ui.js";
import { api } from "/agent/js/api.js";
import { wallet, signIn, openConnect, onWallet } from "/agent/js/wallet.js";

const ST = { active: ["Running", "up"], paused: ["Paused", "warn"], stopped: ["Stopped", ""], finished: ["Finished", ""] };
const PS = { pending: "waiting for your signature", submitted: "opened in Swap", done: "signed", rejected: "dismissed", expired: "not signed in time", failed: "failed" };
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
const at = (ms) => new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const n = (v) => +Number(v).toPrecision(6);

function css() {
  if (document.querySelector("style[data-loom]")) return;
  document.head.append(h("style", { "data-loom": "1" }, `
.lm-page { display: grid; gap: 16px; }
.lm-box { padding: 18px; }
.lm-box h3 { margin: 0 0 8px; font-size: 15px; }
.lm-form { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; align-items: end; }
.lm-form label { display: grid; grid-template-rows: auto auto; align-content: end; gap: 4px; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--faint); min-width: 0; }
.lm-form input, .lm-form select { width: 100%; min-width: 0; font-size: 14px; text-transform: none; letter-spacing: 0; }
.lm-form .lm-coin { grid-column: span 3; }
.lm-sum { margin: 12px 0 0; font-size: 13.5px; color: var(--muted); }
.lm-go { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
.lm-plans { display: grid; gap: 12px; }
.lm-plan { padding: 14px 16px; border: 1px solid var(--line-2); border-radius: 12px; display: grid; gap: 10px; }
.lm-plan-h { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.lm-plan-h b { font-size: 15px; }
.lm-chip { font-size: 10.5px; letter-spacing: .06em; text-transform: uppercase; border: 1px solid var(--line-3); border-radius: 999px; padding: 1px 8px; color: var(--muted); white-space: nowrap; }
.lm-chip.up { color: var(--up); border-color: var(--up); } .lm-chip.warn { color: var(--warn); border-color: var(--warn); } .lm-chip.down { color: var(--down); border-color: var(--down); }
.lm-bar { height: 6px; border-radius: 99px; background: var(--bg-2); overflow: hidden; display: flex; }
.lm-bar i { display: block; height: 100%; } .lm-bar .p { background: var(--up); } .lm-bar .s { background: var(--warn); }
.lm-meta { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 12.5px; color: var(--muted); }
.lm-acts { display: flex; gap: 8px; flex-wrap: wrap; margin-left: auto; }
.lm-log { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.lm-log li { padding: 8px 10px; border-radius: 10px; border: 1px solid var(--line-2); background: var(--bg-2); font-size: 13px; display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }
.lm-log li span.w { flex: 1 1 260px; min-width: 0; overflow-wrap: anywhere; }
.lm-rules { margin: 0; padding-left: 18px; display: grid; gap: 6px; font-size: 13.5px; }
@media (max-width: 760px) { .lm-form { grid-template-columns: repeat(2, minmax(0, 1fr)); } .lm-form .lm-coin { grid-column: span 2; } }`));
}

export async function mount(view, ctx = {}) {
  css();
  let alive = true, data = null, timer = 0;
  const intro = h("section", { class: "panel lm-box" },
    h("h3", {}, "Buy on a schedule, with the Gate checking every buy"),
    h("p", { class: "fine", style: { margin: 0 } }, "Pick a coin, an amount and how often. At every turn Troya runs the Gate on that exact buy. If the coin turned bad on the way, the turn is skipped and you are told why. If it passes, a buy waits in your inbox and Telegram for you to sign in your own wallet. Troya holds no key and sends nothing for you."));
  const formBox = h("section", { class: "panel lm-box" });
  const plansBox = h("section", { class: "panel lm-box" });
  const rulesBox = h("section", { class: "panel lm-box" },
    h("h3", {}, "How Loom works"),
    h("ul", { class: "lm-rules" },
      h("li", {}, "Every buy is signed by you, in your own wallet. Troya never holds a key, never sends a transaction for you and pays no gas."),
      h("li", {}, "At each turn the Gate checks the buy from your wallet at your size: route, sell test, tax, honeypot, dev and launch checks. A failed check, or one that could not read the chain, skips that turn. Nothing is bought on a check that did not happen."),
      h("li", {}, "A passed buy can be signed for 60 minutes. Swap quotes it again and runs the Gate again before your wallet asks you to sign."),
      h("li", {}, "Three buys in a row left unsigned pause the plan, so a forgotten plan stops writing to you."),
      h("li", {}, "Link Telegram in Settings to get each buy there as well as in your inbox.")));
  view.append(h("div", { class: "lm-page" }, intro, formBox, plansBox, rulesBox));

  async function ensureSession() {
    if (wallet.session) return true;
    if (!wallet.address) { openConnect(); toast("Connect and sign in, then try again.", "", 4500); return false; }
    await signIn();
    return !!wallet.session;
  }

  /* ---------- the form ---------- */
  const coin = h("input", { class: "input", type: "text", placeholder: "0x… coin address", spellcheck: "false", value: /^0x[0-9a-fA-F]{40}$/.test(ctx.parts?.[0] || "") ? ctx.parts[0] : "" });
  const pay = h("select", { class: "input" }, h("option", { value: "eth" }, "ETH"), h("option", { value: "usdg" }, "USDG"));
  const amount = h("input", { class: "input", type: "number", min: "0", step: "any", value: "0.005" });
  const every = h("select", { class: "input" }, ...[[1, "Every hour"], [4, "Every 4 hours"], [12, "Every 12 hours"], [24, "Every day"], [72, "Every 3 days"], [168, "Every week"]].map(([v, l]) => h("option", { value: String(v), selected: v === 24 }, l)));
  const turns = h("input", { class: "input", type: "number", min: "2", max: "60", step: "1", value: "10" });
  const slip = h("input", { class: "input", type: "number", min: "0.3", max: "5", step: "0.1", value: "1" });
  const sum = h("p", { class: "lm-sum" });
  const go = h("button", { class: "btn primary", type: "button" }, "Start the plan");
  const res = h("div", {});
  const paint = () => {
    const a = Number(amount.value), t = Math.round(Number(turns.value)), e = Number(every.value), sym = pay.value === "usdg" ? "USDG" : "ETH";
    if (!(a > 0) || !(t >= 2)) { sum.textContent = ""; return; }
    const days = (t - 1) * e / 24;
    sum.textContent = `${t} buys of ${n(a)} ${sym}, ${every.selectedOptions[0].textContent.toLowerCase()}: ${n(a * t)} ${sym} in total if every one passes and you sign it, the last one ${days < 1 ? `${Math.round(days * 24)} hours` : `${+days.toFixed(1)} days`} after the first.`;
  };
  pay.addEventListener("change", () => { amount.value = pay.value === "usdg" ? "10" : "0.005"; paint(); });
  for (const el of [amount, every, turns]) el.addEventListener("input", paint);
  go.addEventListener("click", async () => {
    if (!(await ensureSession())) return;
    go.disabled = true; go.textContent = "Checking the coin…"; clear(res);
    try {
      const r = await api.post("/api/loom", { token: coin.value.trim(), pay: pay.value, amount: amount.value, everyH: Number(every.value), turns: Number(turns.value), slippage: Number(slip.value) });
      const fail = (r.firstGate?.checks || []).find((c) => c.status === "fail");
      clear(res, h("p", { class: "fine" }, `Plan started for $${r.plan.symbol}. The first turn runs in about a minute.${fail ? ` Right now the Gate would skip it: ${fail.label}: ${fail.detail}` : r.firstGate?.pass ? " Right now the Gate passes it." : ""}`));
      toast(`Loom: $${r.plan.symbol} plan started`, "ok");
      load();
    } catch (e) { toast(e.message, "error"); }
    finally { go.disabled = false; go.textContent = "Start the plan"; }
  });
  clear(formBox, h("h3", {}, "New plan"),
    h("div", { class: "lm-form" },
      h("label", { class: "lm-coin" }, "Coin", coin), h("label", {}, "Pay with", pay), h("label", {}, "Each buy", amount),
      h("label", {}, "How often", every), h("label", {}, "Buys", turns), h("label", {}, "Slippage %", slip)),
    sum, h("div", { class: "lm-go" }, go, h("span", { class: "fine" }, "Starting a plan asks for nothing in your wallet.")), res);
  paint();

  /* ---------- my plans ---------- */
  async function act(p, action, btn) {
    btn.disabled = true;
    try { await api.post(`/api/loom/${p.id}`, { action }); load(); } catch (e) { toast(e.message, "error"); btn.disabled = false; }
  }
  function sign(p, l) {
    const q = new URLSearchParams({ in: p.payToken && p.payToken !== "native" ? p.payToken : "eth", out: p.token, amount: String(p.amount), proposal: l.proposalId });
    api.post("/api/inbox/proposal-done", { id: l.proposalId, status: "submitted", note: "Opened in Swap from Loom" }).catch(() => {});
    (ctx.go || ((x) => { location.hash = x; }))(`#/swap?${q}`);
  }
  function logLine(p, l) {
    if (l.kind === "resumed") return h("li", {}, h("span", { class: "lm-chip" }, "Resumed"), h("span", { class: "w fine" }, at(l.at)));
    if (l.kind === "skipped") return h("li", {}, h("span", { class: "lm-chip down" }, `Turn ${l.turn}: skipped`), h("span", { class: "w" }, l.why), h("span", { class: "fine" }, at(l.at)));
    const ps = l.proposal?.status || "expired";
    const open = ps === "pending";
    return h("li", {},
      h("span", { class: `lm-chip ${ps === "done" || ps === "submitted" ? "up" : open ? "warn" : ""}` }, `Turn ${l.turn}: ${l.caution ? "passed with a caution" : "passed"}`),
      h("span", { class: "w" }, `${PS[ps] || ps}${l.caution ? `. ${l.caution}` : ""}`),
      l.proposal?.hash ? h("a", { class: "link", href: `https://robinhoodchain.blockscout.com/tx/${l.proposal.hash}`, target: "_blank", rel: "noopener" }, "transaction") : null,
      open ? h("button", { class: "btn primary sm", type: "button", onclick: () => sign(p, l) }, "Sign in my wallet") : null,
      h("span", { class: "fine" }, at(l.at)));
  }
  function planCard(p) {
    const [label, cls] = ST[p.status] || [p.status, ""];
    const acts = [];
    if (p.status === "active") acts.push(h("button", { class: "btn sm", type: "button", onclick: (e) => act(p, "pause", e.currentTarget) }, "Pause"));
    if (p.status === "paused") acts.push(h("button", { class: "btn primary sm", type: "button", onclick: (e) => act(p, "resume", e.currentTarget) }, "Resume"));
    if (p.status === "active" || p.status === "paused") acts.push(h("button", { class: "btn ghost sm", type: "button", onclick: (e) => act(p, "stop", e.currentTarget) }, "Stop"));
    const pct = (x) => `${Math.min(100, (x / p.turns) * 100)}%`;
    return h("article", { class: "lm-plan" },
      h("div", { class: "lm-plan-h" }, h("b", {}, h("a", { class: "link", href: `#/gate/${p.token}` }, `$${p.symbol}`)), h("span", { class: `lm-chip ${cls}` }, label),
        h("span", { class: "fine" }, `${p.amount} ${p.paySymbol} ${p.every}`), h("div", { class: "lm-acts" }, ...acts)),
      h("div", { class: "lm-bar", title: `${p.done} passed, ${p.skipped} skipped, of ${p.turns}` }, h("i", { class: "p", style: { width: pct(p.done) } }), h("i", { class: "s", style: { width: pct(p.skipped) } })),
      h("div", { class: "lm-meta" }, h("span", {}, `${p.done} passed · ${p.skipped} skipped · ${p.turns - p.done - p.skipped} to go`),
        p.nextAt ? h("span", {}, `next turn ${at(p.nextAt)}`) : null, p.pausedWhy ? h("span", {}, p.pausedWhy) : null,
        h("span", {}, `slippage ${p.slippagePct}%`), h("span", {}, `started ${ago(p.createdAt)}`), h("span", { class: "fine" }, short(p.token))),
      p.log.length ? h("ul", { class: "lm-log" }, ...p.log.slice(0, 12).map((l) => logLine(p, l))) : h("p", { class: "fine", style: { margin: 0 } }, "No turn has run yet."));
  }
  function paintPlans() {
    if (!wallet.address || !wallet.session) {
      clear(plansBox, h("h3", {}, "Your plans"), h("p", { class: "fine" }, "Sign in with your wallet to see and start your plans."),
        h("button", { class: "btn primary sm", type: "button", onclick: async () => { try { if (await ensureSession()) load(); } catch (e) { toast(e.message, "error"); } } }, wallet.address ? "Sign in" : "Connect wallet"));
      return;
    }
    if (!data) { clear(plansBox, h("h3", {}, "Your plans"), h("p", { class: "fine" }, "Loading…")); return; }
    clear(plansBox, h("h3", {}, "Your plans"), data.plans.length ? h("div", { class: "lm-plans" }, ...data.plans.map(planCard)) : h("p", { class: "fine" }, "No plan yet. Start one above."));
  }
  async function load() {
    if (!wallet.session) { data = null; paintPlans(); return; }
    try { const d = await api.get("/api/loom"); if (alive) { data = d; paintPlans(); } }
    catch (e) { if (alive) clear(plansBox, h("h3", {}, "Your plans"), h("p", { class: "fine" }, e.message)); }
  }
  const off = onWallet(() => { if (alive) load(); });
  paintPlans();
  timer = setInterval(() => { if (alive && wallet.session && !document.hidden) load(); }, 30_000);
  return () => { alive = false; clearInterval(timer); off?.(); };
}
