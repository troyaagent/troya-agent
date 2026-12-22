// F100 Medon (V11 Penelope, idea by lynx_evo in the Telegram group, 30 Nov 2026): follow a coin's dev wallet. Medon was
// the herald of Ithaca who overheard the suitors' plot and went straight to Penelope. Here the plot is a dev quietly selling,
// pulling liquidity or launching the next coin while holders watch the chart.
//
// Follow: /dev 0x… in a private chat with @TrojanTroya_bot (a coin: its Pons deployer, or the wallet that created the
// contract; a wallet: that wallet), or the "Follow the dev" link on a check page (t.me/TrojanTroya_bot?start=dev_0x…).
// /devs lists them, /undev 0x… stops one. Every two minutes each followed wallet is read from Blockscout PRO (its token
// transfers out and its transactions), and a note goes to every follower when it:
//   · sells: coins out to a pool, curve or router (at least 0.05% of that coin's supply)
//   · burns: coins sent to the zero or dead address, or burned (0.01% of supply or more; vault shares redeemed are not burns)
//   · adds or pulls liquidity: a transaction to the Uniswap v3 or v4 position manager, read by which way the coins moved
//   · launches another coin: a transaction to the Pons factory or Pons LaunchAndBuy that minted a new coin
//   · moves a big bag: 1% or more of a coin's supply to another plain wallet (the usual step before a sell from elsewhere)
// The first read of a wallet only records where it stands: nothing fires on its past. Reads only; nothing here trades,
// signs or moves funds. GET /api/medon/:wallet gives anyone the same reading: its Pons launches and its last actions.
import { getAddress, isAddress } from "ethers";
import { HttpError } from "./api.mjs";

const FILE = "medon.json";   // { chats: { chatId: [{ wallet, coin, at }] }, cur: { wallet: { block, seen: [tx] } }, events: [] }
const TICK_MS = 2 * 60_000;
const PER_CHAT = 10;
const PER_TICK = 40;
const SELL_MIN = 0.0005, MOVE_MIN = 0.01, BURN_MIN = 0.0001;   // shares of the coin's supply
const SITE = "https://troya.codes", BOT = "TrojanTroya_bot", SCAN = "https://robinhoodchain.blockscout.com";
const LP_MANAGERS = new Map([["0x73991a25c818bf1f1128deaab1492d45638de0d3", "Uniswap v3"], ["0x58daec3116aae6d93017baaea7749052e8a04fa7", "Uniswap v4"]]);
const LAUNCHERS = new Set(["0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e", "0xe33e9e479df8802cb0866d5d05258bec4cf62948"]);   // Pons factory, LaunchAndBuy
const DEAD = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);
const PARKED = /stake|vault|index|escrow|lock|treasury|safe/i;   // a contract that holds coins for the dev is not a sale
const lc = (s) => String(s || "").toLowerCase();
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
let store = null;
let st = { chats: {}, cur: {}, events: [] };
let busy = false, rot = 0;

async function bs(path) {
  const key = process.env.BLOCKSCOUT_API_KEY || "";
  const url = key ? `https://api.blockscout.com/4663/api/v2${path}` : `${SCAN}/api/v2${path}`;
  // a 429 is a busy moment, not an answer: up to three more tries with a short backoff (Polites, 22 Dec 2026)
  for (let t = 0; ; t++) {
    const r = await fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) });
    if (r.status === 429 && t < 3) { await new Promise((ok) => setTimeout(ok, 700 * (t + 1) + Math.random() * 400)); continue; }
    if (!r.ok) throw Object.assign(new Error(`Blockscout ${r.status}`), { httpStatus: r.status });
    return r.json();
  }
}
// what the page says when a read it needs did not come back: never an empty list that looks like a quiet dev
const unread = (what) => new HttpError(503, `${what} could not be read right now (the explorer or the node did not answer). Nothing was judged, so this is not a clean result. Try again in a minute.`);
async function save() { await store.writeJson(FILE, { ...st, events: st.events.slice(-300) }).catch((e) => console.warn("[medon] save", e.message)); }

const fmt = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString("en-US", { maximumFractionDigits: 4 }));
function sized(t) {
  const dec = Number(t.token?.decimals ?? 18), v = BigInt(t.total?.value || "0"), sup = BigInt(t.token?.total_supply || "0");
  return { amount: Number(v) / 10 ** dec, share: sup > 0n ? Number((v * 1_000_000n) / sup) / 1_000_000 : null, symbol: t.token?.symbol || "tokens", token: t.token?.address_hash || t.token?.address || null };
}
const pctTxt = (s) => (s == null ? "" : s < 0.0001 ? " (under 0.01% of supply)" : ` (${s >= 0.01 ? (s * 100).toFixed(1) : (s * 100).toFixed(2)}% of supply)`);

/** The last actions of a wallet, classified, newest first (block, tx, kind, line, token, share). Two Blockscout reads, plus
 *  one per liquidity or launch transaction among them. */
export async function actionsOf(wallet, { since = 0 } = {}) {
  const w = lc(wallet);
  const [tts, txs] = await Promise.all([bs(`/addresses/${w}/token-transfers?type=ERC-20&filter=from`), bs(`/addresses/${w}/transactions?filter=from`)]);
  const out = [], handled = new Set();
  for (const tx of txs?.items || []) {
    const block = Number(tx.block_number || tx.block || 0);
    if (block <= since || tx.status !== "ok") continue;
    const to = lc(tx.to?.hash), hash = tx.hash;
    if (LP_MANAGERS.has(to)) {
      handled.add(hash);
      const moves = await bs(`/transactions/${hash}/token-transfers?type=ERC-20`).catch(() => null);
      const outs = (moves?.items || []).filter((m) => lc(m.from?.hash) === w), ins = (moves?.items || []).filter((m) => lc(m.to?.hash) === w);
      const list = (xs) => xs.map((m) => { const s = sized(m); return `${fmt(s.amount)} $${esc(s.symbol)}`; }).join(" + ");
      const kind = outs.length && !ins.length ? "lp-add" : ins.length && !outs.length ? "lp-pull" : "lp-change";
      const line = kind === "lp-add" ? `Added liquidity on ${LP_MANAGERS.get(to)}: ${list(outs)}` : kind === "lp-pull" ? `Pulled liquidity from ${LP_MANAGERS.get(to)}: ${list(ins)}` : `Changed a liquidity position on ${LP_MANAGERS.get(to)}${outs.length ? `: in ${list(outs)}` : ""}${ins.length ? `${outs.length ? "," : ":"} out ${list(ins)}` : ""}`;
      out.push({ block, at: tx.timestamp, tx: hash, kind, line, token: sized((outs[0] || ins[0]) || {}).token });
    } else if (LAUNCHERS.has(to) && /launch/i.test(tx.method || "")) {
      handled.add(hash);
      const moves = await bs(`/transactions/${hash}/token-transfers?type=ERC-20`).catch(() => null);
      const minted = (moves?.items || []).find((m) => m.type === "token_minting");
      const tok = minted?.token?.address_hash || minted?.token?.address || null;
      out.push({ block, at: tx.timestamp, tx: hash, kind: "launch", token: tok, line: `Launched a new coin${minted?.token?.symbol ? `: $${esc(minted.token.symbol)}` : ""}${tok ? ` <code>${short(getAddress(tok))}</code>` : ""}` });
    }
  }
  for (const t of tts?.items || []) {
    const block = Number(t.block_number || 0);
    if (block <= since || handled.has(t.transaction_hash)) continue;
    const to = lc(t.to?.hash), s = sized(t);
    if (t.type === "token_minting") continue;
    // vault and index shares burned on a withdrawal are a redemption, not a burn of the coin
    if (t.type === "token_burning" && /index|vault|share|staked|\blp\b/i.test(`${t.token?.name || ""} ${t.token?.symbol || ""}`)) continue;
    if ((t.type === "token_burning" || DEAD.has(to)) && s.share != null && s.share < BURN_MIN) continue;
    if (t.type === "token_burning" || DEAD.has(to)) out.push({ block, at: t.timestamp, tx: t.transaction_hash, kind: "burn", token: s.token, share: s.share, line: `Burned ${fmt(s.amount)} $${esc(s.symbol)}${pctTxt(s.share)}` });
    else if (t.to?.is_contract) {
      if (PARKED.test(t.to?.name || "")) continue;
      if (s.share != null && s.share < SELL_MIN) continue;
      out.push({ block, at: t.timestamp, tx: t.transaction_hash, kind: "sell", token: s.token, share: s.share, line: `Sold ${fmt(s.amount)} $${esc(s.symbol)}${pctTxt(s.share)}` });
    } else if (s.share != null && s.share >= MOVE_MIN) {
      out.push({ block, at: t.timestamp, tx: t.transaction_hash, kind: "move", token: s.token, share: s.share, line: `Moved ${fmt(s.amount)} $${esc(s.symbol)}${pctTxt(s.share)} to another wallet <code>${short(getAddress(to))}</code>` });
    }
  }
  return out.sort((a, b) => b.block - a.block);
}

/** Pons launches by this wallet (Troya's dev track reader, cached 30 minutes): a one-token builder or a serial launcher. */
// The RPC read is tried first; when it cannot answer (a free node's range limit), Blockscout's indexed log search answers
// the same question in one call: every TokenLaunched event of the Pons factory with this wallet as the deployer topic.
const T_LAUNCH = "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607";
const launchMemo = new Map();
async function launches(wallet) {
  const w = lc(wallet), hit = launchMemo.get(w);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.v;
  let v = null;
  try { v = await (await import("./devtrack.mjs")).launchesOf(wallet); } catch { /* Blockscout below */ }
  if (!v) {
    try {
      const key = process.env.BLOCKSCOUT_API_KEY || "";
      const base = key ? "https://api.blockscout.com/4663/api" : `${SCAN}/api`;
      const q = new URLSearchParams({ module: "logs", action: "getLogs", address: "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e", fromBlock: "0", toBlock: "latest",
        topic0: T_LAUNCH, topic3: "0x" + "0".repeat(24) + w.slice(2), topic0_3_opr: "and", page: "1", offset: "1000" });
      const r = await fetch(`${base}?${q}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) }).then((x) => x.json());
      if (Array.isArray(r?.result)) v = r.result.map((l) => ({ token: "0x" + String(l.topics?.[1] || "").slice(26), block: Number(BigInt(l.blockNumber)), dev: w, tx: l.transactionHash }));
      else if (/no records/i.test(r?.message || "")) v = [];
      // Pons v3 launches (2 Dec 2026): the v3 factory, deployer in topic 2
      const q3 = new URLSearchParams({ module: "logs", action: "getLogs", address: "0x134216dE473810945cD63d6c874e7a5c42E64ced", fromBlock: "0", toBlock: "latest",
        topic0: "0x842c5bda411a0e2bd89d5c6ff6127908991b5ace838b8ffea29341800846f331", topic2: "0x" + "0".repeat(24) + w.slice(2), topic0_2_opr: "and", page: "1", offset: "1000" });
      const r3 = await fetch(`${base}?${q3}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null);
      if (Array.isArray(r3?.result) && v) v = v.concat(r3.result.map((l) => ({ token: "0x" + String(l.topics?.[1] || "").slice(26), block: Number(BigInt(l.blockNumber)), dev: w, tx: l.transactionHash, v3: true })));
      // an unread v3 list is not "no v3 launch" (Polites follow-up, 22 Dec 2026): half a record cached for 30 minutes read as
      // a dev with fewer launches; the count stays unknown (null) and the next look asks again
      else if (!/no records/i.test(r3?.message || "")) v = null;
    } catch { /* unknown: said nothing */ }
  }
  if (v) launchMemo.set(w, { at: Date.now(), v });
  return v;
}

// the dev wallet behind an address: a coin → its Pons deployer (or the wallet that created the contract); a wallet → itself
async function devOf(a) {
  const { ponsState, rpc } = await import("./robinhood.mjs");
  const ps = await ponsState(a).catch(() => null);
  if (ps?.deployer) return { wallet: getAddress(ps.deployer), coin: getAddress(a), via: "Pons deployer" };
  // an unread code is not "a wallet": a coin read as a wallet shows a dev with nothing done (Polites, 22 Dec 2026)
  const code = await rpc("robinhood", "eth_getCode", [a, "latest"]).catch(() => { throw unread("Whether this address is a coin or a wallet"); });
  if (String(code || "0x").length <= 2) return { wallet: getAddress(a), coin: null, via: "wallet" };
  const info = await bs(`/addresses/${a}`).catch((e) => { if (e.httpStatus === 404) return null; throw unread("The wallet that created this contract"); });
  if (info?.token && info?.creator_address_hash) return { wallet: getAddress(info.creator_address_hash), coin: getAddress(a), via: "contract creator" };
  return { wallet: getAddress(a), coin: null, via: "contract wallet" };
}

async function tgSend(chat, text, markup = null) {
  const T = process.env.TELEGRAM_BOT_TOKEN;
  if (!T) return false;
  const r = await fetch(`https://api.telegram.org/bot${T}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ chat_id: chat, text: text.slice(0, 3800), parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(markup ? { reply_markup: markup } : {}) }),
  }).then((x) => x.json()).catch(() => null);
  if (r && !r.ok && /blocked|chat not found|deactivated/i.test(r.description || "")) { delete st.chats[String(chat)]; await save(); }
  return !!r?.ok;
}

const followersOf = (w) => Object.entries(st.chats).filter(([, l]) => (l || []).some((x) => lc(x.wallet) === lc(w))).map(([c, l]) => ({ chat: c, coin: l.find((x) => lc(x.wallet) === lc(w))?.coin || null }));

async function tick() {
  if (busy || !store) return;
  busy = true;
  try {
    const wallets = [...new Set(Object.values(st.chats).flat().map((x) => lc(x.wallet)))];
    if (!wallets.length) return;
    const n = Math.min(PER_TICK, wallets.length), start = rot % wallets.length;
    const slice = Array.from({ length: n }, (_, i) => wallets[(start + i) % wallets.length]);
    rot = (rot + n) % Math.max(1, wallets.length);
    for (const w of slice) {
      const cur = st.cur[w];
      if (!cur) {   // first read: where it stands now, nothing sent about the past
        const [t1, t2] = await Promise.all([bs(`/addresses/${w}/transactions?filter=from`), bs(`/addresses/${w}/token-transfers?type=ERC-20&filter=from`)]).catch(() => [null, null]);
        if (!t1 && !t2) continue;
        st.cur[w] = { block: Math.max(Number(t1?.items?.[0]?.block_number || 0), Number(t2?.items?.[0]?.block_number || 0)), at: Date.now() };
        continue;
      }
      const acts = await actionsOf(w, { since: cur.block }).catch((e) => { console.warn("[medon]", short(w), e.message); return null; });
      if (!acts || !acts.length) continue;
      cur.block = Math.max(cur.block, ...acts.map((a) => a.block));
      const fresh = acts.reverse();
      for (const a of fresh) st.events.push({ wallet: getAddress(w), ...a, seenAt: Date.now() });
      const W = getAddress(w);
      for (const f of followersOf(w)) {
        const lines = fresh.slice(-8).map((a) => `· ${a.line} · <a href="${SCAN}/tx/${a.tx}">tx</a>`).join("\n");
        const coinBtn = f.coin ? [{ text: "Check the coin", url: `${SITE}/check/${f.coin}` }] : [];
        await tgSend(f.chat, `<b>Medon</b> · dev wallet <code>${W}</code>${f.coin ? ` (behind <a href="${SITE}/check/${f.coin}">${short(f.coin)}</a>)` : ""}\n${lines}${fresh.length > 8 ? `\n…and ${fresh.length - 8} more on Blockscout` : ""}`,
          { inline_keyboard: [[...coinBtn, { text: "Wallet on Blockscout", url: `${SCAN}/address/${W}` }, { text: "Stop", callback_data: `md:u:${W}` }]] });
      }
    }
    await save();
  } finally { busy = false; }
}

// Dev Radar (7 Dec 2026): its calls on a dev group reach every chat that follows any wallet of that group
export async function tellFollowers(wallets, html, markup = null) {
  if (!st || process.env.MEDON === "0") return 0;
  const want = new Set((wallets || []).map(lc));
  const chats = Object.entries(st.chats).filter(([, l]) => (l || []).some((x) => want.has(lc(x.wallet)))).map(([c]) => c);
  let n = 0;
  for (const c of chats) if (await tgSend(c, html, markup)) n++;
  return n;
}

function listView(chat) {
  const l = st.chats[chat] || [];
  if (!l.length) return "You don't follow any dev wallet. /dev 0x… with a coin or a wallet to start.";
  return `<b>Dev wallets you follow</b> (${l.length}/${PER_CHAT})\n${l.map((x) => `· <code>${x.wallet}</code>${x.coin ? ` · behind ${short(x.coin)}` : ""}\n  /undev ${x.wallet}`).join("\n")}`;
}

/** /dev, /undev, /devs (and start=dev_0x…) from the bot, private chats only. */
export async function botCommand(cmd, arg, m) {
  const chat = String(m.chat.id);
  const a0 = (String(arg || "").match(/0x[0-9a-fA-F]{40}/) || [])[0];
  if (m.chat.type !== "private") return `Follow a dev wallet in a private chat with me, so the notes reach only you: <a href="https://t.me/${BOT}?start=dev_${a0 || ""}">open the chat</a>`;
  if (cmd === "devs") return listView(chat);
  if (!a0) return cmd === "undev" ? listView(chat) : "Usage: /dev 0x… with a coin (Troya follows its dev wallet) or a wallet. You get a note here when it sells, burns, adds or pulls liquidity, or launches another coin.";
  const A = getAddress(lc(a0));
  if (cmd === "undev") {
    const l = st.chats[chat] || [];
    const left = l.filter((x) => lc(x.wallet) !== lc(A) && lc(x.coin) !== lc(A));
    const had = left.length !== l.length;
    if (left.length) st.chats[chat] = left; else delete st.chats[chat];
    await save();
    return had ? `Stopped: no more notes for <code>${A}</code>.` : `You were not following <code>${A}</code>.`;
  }
  const d = await devOf(A);
  const l = st.chats[chat] || [];
  const already = l.some((x) => lc(x.wallet) === lc(d.wallet));
  if (!already && l.length >= PER_CHAT) return `You follow ${PER_CHAT} dev wallets already. /devs lists them; /undev one to add another.`;
  if (!already) st.chats[chat] = [...l, { wallet: d.wallet, coin: d.coin, at: Date.now() }];
  await save();
  setTimeout(() => tick().catch(() => {}), 1000).unref?.();   // records where the wallet stands now
  const ls = await launches(d.wallet);
  const recent = await actionsOf(d.wallet).catch(() => []);
  const profile = ls == null ? "" : ls.length <= 1 ? (ls.length ? "\nOne Pons coin launched from this wallet." : "\nNo Pons launch from this wallet.") : `\n${ls.length} Pons coins launched from this wallet: a serial launcher.`;
  const last = recent.slice(0, 4).map((a) => `· ${a.line} · <a href="${SCAN}/tx/${a.tx}">tx</a>`).join("\n");
  return {
    text: `${already ? "Already following" : "Following"} the dev wallet <code>${d.wallet}</code>${d.coin ? ` (${d.via} of <a href="${SITE}/check/${d.coin}">${short(d.coin)}</a>)` : ""}.${profile}
You get a note here when it sells, burns, adds or pulls liquidity, launches another coin, or moves 1% or more of a coin's supply to another wallet.${last ? `\n\n<b>Its last actions</b>\n${last}` : ""}
/devs lists yours · /undev ${d.wallet} stops`,
    markup: { inline_keyboard: [[{ text: "Wallet on Blockscout", url: `${SCAN}/address/${d.wallet}` }, { text: "Stop", callback_data: `md:u:${d.wallet}` }]] },
  };
}

/** The Stop button under a note or a /dev answer. */
export async function onCallback(cq, tg) {
  const m = /^md:u:(0x[0-9a-fA-F]{40})$/.exec(cq.data || "");
  const msg = cq.message;
  if (!m || !msg || msg.chat?.type !== "private") return tg("answerCallbackQuery", { callback_query_id: cq.id });
  await botCommand("undev", m[1], { chat: msg.chat, from: cq.from }).catch(() => null);
  await tg("answerCallbackQuery", { callback_query_id: cq.id, text: "Stopped: no more notes for this dev wallet." });
  const kb = (msg.reply_markup?.inline_keyboard || []).map((row) => row.filter((b) => b.callback_data !== cq.data)).filter((row) => row.length);
  await tg("editMessageReplyMarkup", { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: kb } }).catch(() => {});
  return true;
}

export async function register(r, ctx) {
  store = ctx.store;
  st = await store.readJson(FILE, { chats: {}, cur: {}, events: [] }).catch(() => st);
  st.chats ||= {}; st.cur ||= {}; st.events ||= [];
  r.get("/api/medon/:wallet", async ({ params }) => {
    if (!isAddress(String(params.wallet || ""))) throw new HttpError(400, "Send a wallet or coin address (0x + 40 hex characters).");
    const d = await devOf(getAddress(lc(params.wallet)));
    // a part that could not be read is said as unread, and the parts that were read still come back (22 Dec 2026: one unread
    // list of last actions made the whole answer a 503, which hid the Dev DNA panel that only needs the launches)
    const [ls, acts] = await Promise.all([launches(d.wallet), actionsOf(d.wallet).catch(() => null)]);
    const coins = await dnaOf(ls).catch(() => null);
    if (ls == null && acts == null) throw unread("This wallet's launches and last actions");
    const unreadParts = [ls == null && "the Pons launches", acts == null && "the last actions"].filter(Boolean);
    return { wallet: d.wallet, coin: d.coin, via: d.via, ponsLaunches: ls == null ? null : ls.length, launches: (ls || []).slice(-20).map((x) => ({ token: getAddress(x.token), tx: x.tx, block: x.block })), coins,
      recent: acts == null ? null : acts.slice(0, 20).map((a) => ({ ...a, line: a.line.replace(/<[^>]+>/g, "") })), followers: followersOf(d.wallet).length,
      ...(unreadParts.length ? { partial: true, unread: unreadParts, unreadNote: `Could not read ${unreadParts.join(" or ")} right now (the explorer or the node did not answer): that part is unknown, not empty.` } : {}),
      follow: `https://t.me/${BOT}?start=dev_${d.wallet}`,
      note: "Read from Blockscout: sells (to a pool, curve or router, 0.05% of supply or more), burns, liquidity added or pulled on Uniswap v3/v4, Pons launches, and moves of 1% or more to another wallet. Reads only." };
  }, { weight: 2, perMin: 20 });
  if (process.env.MEDON === "0") return;
  setTimeout(() => tick().catch((e) => console.warn("[medon]", e.message)), 70_000).unref?.();
  setInterval(() => tick().catch((e) => console.warn("[medon]", e.message)), TICK_MS).unref?.();
}

// Dev DNA (idea by lynx_evo, 6 Dec 2026, under the Cluster map of a coin page): every coin the dev launched on Pons, newest
// first, with what it became: Troya's board row (market cap, the money side of its pools, 24h move) when it still trades,
// its own symbol from the chain when it no longer does, and what the Gate said when Sentry checked it at launch.
async function dnaOf(ls) {
  if (!ls?.length) return ls ? [] : null;
  const [M, R, F] = await Promise.all([import("./market.mjs").catch(() => null), import("./robinhood.mjs").catch(() => null), import("./fates.mjs").catch(() => null)]);
  const list = ls.slice(-30).reverse();
  const verdicts = F ? await F.launchVerdicts(list.map((x) => x.token)).catch(() => ({})) : {};
  let reads = 0;
  return Promise.all(list.map(async (x) => {
    const a = getAddress(lc(x.token)), row = M?.indexRow?.(a) || null;
    let symbol = row?.symbol || null, name = row?.name || null;
    if (!symbol && R && reads++ < 15) { const m = await R.tokenMeta(a).catch(() => null); symbol = m?.symbol || null; name = m?.name || null; }
    return { address: a, symbol, name, block: x.block, tx: x.tx || null, listed: !!row, mcapUsd: row?.mcapUsd ?? null,
      liquidityUsd: row?.realLiquidityUsd ?? null, change24h: row?.change24h ?? null, launchVerdict: verdicts[lc(a)]?.v || null };
  }));
}

export const _test = { actionsOf, devOf, setStore: (s) => { store = s; }, state: () => st };
