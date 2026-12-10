// F20 · Social layer, X: Sign in with X and Troya answering on X.
//   GET  /api/x/login?for=link   → Sign in with X (OAuth 2.0 + PKCE) for a signed-in wallet: links that X account to it
//   GET  /api/x/login?for=bot    → the @Troyaagent account authorizes Troya to answer its mentions (only that handle counts)
//   GET  /api/x/callback         → finishes either sign-in and goes back to the app
//   GET  /api/x/me               → the X account linked to your wallet          POST /api/x/unlink → removes the link
//   GET  /api/x/handle?address=  → public: the X handle linked to an address (leaderboard, agent pages)
//   GET  /api/x/status           → public: is Troya on X connected, its mode (off, draft, live), today's X usage
//   GET  /api/x/log              → admins: the mentions Troya saw and what it drafted or posted
//   POST /api/x/mode {mode}      → admins: off | draft | live
//   POST /api/x/poll             → admins: check the mentions now instead of waiting for the next round
// Every X call goes through one daily budget (reads, posts, searches; X_DAILY_* in the env). Over the cap, no call is
// made. X is pay-per-use, so the defaults are small. The bot's tokens are stored encrypted (data/x.key).
import { randomBytes, createHash, createCipheriv, createDecipheriv } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isAddress, getAddress } from "ethers";
import { HttpError } from "./api.mjs";
import { getSession, requireSession } from "./auth.mjs";

const API = "https://api.x.com";
const REDIRECT = process.env.X_REDIRECT || "https://troya.codes/api/x/callback";
const BOT_NAME = String(process.env.X_BOT_USERNAME || "Troyaagent").replace(/^@/, ""), BOT = BOT_NAME.toLowerCase();
// mentions are read every minute (owner, 17 Nov 2026: launches from X should answer fast; the X API credit is paid),
// so the daily read budget covers ~1,440 polls and the post budget covers the launch replies
const CAPS = { reads: Number(process.env.X_DAILY_READS) || 3000, posts: Number(process.env.X_DAILY_POSTS) || 100, search: Number(process.env.X_DAILY_SEARCH) || 30, users: Number(process.env.X_DAILY_USERS) || 100 };
const POLL_MIN = Math.max(1, Number(process.env.X_POLL_MIN) || 1);
const admins = () => String(process.env.X_ADMINS || "").split(",").map((a) => a.trim().toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a));
const lc = (s) => String(s || "").toLowerCase();
const on = () => !!(process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET);

let store = null, dataDir = null, key = null;

/* ---------- the daily budget ---------- */
const today = () => new Date().toISOString().slice(0, 10);
export async function spend(kind, n = 1) {
  if (!store) return false;
  let ok = false;
  await store.update("x-usage.json", {}, (u) => {
    if (u.day !== today()) { u.day = today(); u.reads = 0; u.posts = 0; u.search = 0; u.users = 0; }
    if ((u[kind] || 0) + n > CAPS[kind]) return u;
    u[kind] = (u[kind] || 0) + n; ok = true;
    return u;
  });
  return ok;
}
async function left(kind) { const u = await usage(); return CAPS[kind] - (u[kind] || 0); }
/** What is left of today's budget of one kind (reads, posts, search, users): readers that can do without X step aside early. */
export const budgetLeft = (kind) => (store ? left(kind) : Promise.resolve(0));
async function usage() { const u = await store.readJson("x-usage.json", {}); return u.day === today() ? u : { day: today(), reads: 0, posts: 0, search: 0, users: 0 }; }

/* ---------- the post guard (30 Nov 2026: X locked @Troyaagent for "unusual activity") ----------
 * Every post and reply passes here, from the server and from the team's one-off scripts alike (the state lives in
 * data/x-post-guard.json, shared by both): at least X_MIN_GAP_MS (default 2 minutes) between two posts, so a batch can
 * never go out in one minute again (28 Nov: 11 posts in 60 seconds), and the exact same text is never posted twice
 * within 24 hours (twin replies read as spam). */
const MIN_GAP = Math.max(30_000, Number(process.env.X_MIN_GAP_MS) || 120_000);
let guardChain = Promise.resolve();
async function postGuard(body) {
  const run = guardChain.then(async () => {
    const txt = String(body?.text || "").replace(/\s+/g, " ").trim().toLowerCase();
    const key = createHash("sha256").update(txt).digest("hex").slice(0, 24);
    const st = store ? await store.readJson("x-post-guard.json", { last: 0, texts: {} }).catch(() => ({ last: 0, texts: {} })) : { last: 0, texts: {} };
    const now = Date.now();
    for (const [k, at] of Object.entries(st.texts || {})) if (now - at > 86400_000) delete st.texts[k];
    if ((st.lockedUntil || 0) > now) throw new HttpError(423, "X has the account locked: posting paused until it is unlocked (tried again every 30 minutes).");
    if (st.texts?.[key]) throw new HttpError(409, "The same text was posted on X in the last 24 hours: not posted again.");
    const wait = (st.last || 0) + MIN_GAP - now;
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    st.last = Date.now(); st.texts = { ...(st.texts || {}), [key]: st.last };
    if (store) await store.writeJson("x-post-guard.json", st).catch(() => {});
  });
  guardChain = run.catch(() => {});
  return run;
}
async function xApi(path, { token, method = "GET", body, retried = false } = {}) {
  if (method === "POST" && path === "/2/tweets" && !retried) await postGuard(body);
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    // a bot token that ran out while the reply was being written (2 Dec 2026: a poll took the token, spent minutes on a
    // Troya Check, then posted with it and X said 401): refresh once and send the same call again (the post guard
    // already let this text through, so the retry skips it)
    if (r.status === 401 && !retried && botAccess.has(token)) {
      const fresh = await botTokens({ stale: token }).catch(() => null);
      if (fresh?.access && fresh.access !== token) return xApi(path, { token: fresh.access, method, body, retried: true });
    }
    const msg = `X answered ${r.status}: ${j?.detail || j?.title || j?.errors?.[0]?.message || "error"}`;
    // a locked account: stop trying for 30 minutes instead of knocking on every mention (each try is one more
    // "unusual" event on an account X is already watching)
    if (r.status === 403 && /locked|suspended|restricted/i.test(msg) && store) {
      const st = await store.readJson("x-post-guard.json", { last: 0, texts: {} }).catch(() => ({ last: 0, texts: {} }));
      st.lockedUntil = Date.now() + 30 * 60_000; st.lockedWhy = msg.slice(0, 200);
      await store.writeJson("x-post-guard.json", st).catch(() => {});
      console.warn("[x] account locked by X: posting paused 30 minutes");
    }
    throw new HttpError(r.status === 429 ? 429 : 502, msg);
  }
  return j;
}
async function tokenCall(params) {
  const basic = Buffer.from(`${encodeURIComponent(process.env.X_CLIENT_ID)}:${encodeURIComponent(process.env.X_CLIENT_SECRET)}`).toString("base64");
  const r = await fetch(`${API}/2/oauth2/token`, { method: "POST", headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new HttpError(502, `X sign-in failed: ${j.error_description || j.error || r.status}`);
  return j;
}

/* ---------- encryption for the bot's tokens ---------- */
async function loadKey() {
  const f = join(dataDir, "x.key");
  try { return Buffer.from((await readFile(f, "utf8")).trim(), "hex"); }
  catch { await writeFile(f, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" }).catch(() => {}); return Buffer.from((await readFile(f, "utf8")).trim(), "hex"); }
}
const seal = (obj) => { const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key, iv); const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]); return { iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("hex") }; };
const unseal = (e) => { const d = createDecipheriv("aes-256-gcm", key, Buffer.from(e.iv, "hex")); d.setAuthTag(Buffer.from(e.tag, "hex")); return JSON.parse(Buffer.concat([d.update(Buffer.from(e.ct, "hex")), d.final()]).toString("utf8")); };
// the bot's access tokens seen lately: a 401 on one of these is an expired bot token, never a member's sign-in token
const botAccess = new Set();
let refreshing = null;
// { stale }: the access token X just refused, refreshed even when its clock says it has time left. One refresh at a
// time: X hands out a new refresh token each time, so two at once would leave one holding a used refresh token.
async function botTokens({ stale = null } = {}) {
  const b = await store.readJson("x-bot.json", null);
  if (!b?.enc) return null;
  let t = unseal(b.enc);
  const due = (x) => !!x.refresh && (x.exp - Date.now() < 120_000 || (!!stale && x.access === stale));
  if (due(t)) {
    refreshing ||= (async () => {
      const b2 = await store.readJson("x-bot.json", null);
      let t2 = unseal(b2.enc);
      if (!due(t2)) return t2;                    // another call refreshed it meanwhile
      const j = await tokenCall({ grant_type: "refresh_token", refresh_token: t2.refresh, client_id: process.env.X_CLIENT_ID });
      t2 = { ...t2, access: j.access_token, refresh: j.refresh_token || t2.refresh, scope: j.scope || t2.scope || null, exp: Date.now() + (j.expires_in || 7200) * 1000 };
      await store.writeJson("x-bot.json", { ...b2, enc: seal(t2), refreshedAt: Date.now() });
      return t2;
    })().finally(() => { refreshing = null; });
    t = await refreshing;
  }
  botAccess.add(t.access);
  if (botAccess.size > 20) botAccess.delete(botAccess.values().next().value);
  return t;
}

/* ---------- Sign in with X ---------- */
const pending = new Map();                      // state → { purpose, address, verifier, exp }
const b64u = (b) => b.toString("base64url");
function login(req, res, purpose, back) {
  if (!on()) throw new HttpError(503, "Sign in with X is not configured on this server yet.");
  let address = null;
  const home = back === "launch" ? "/agent#/launch/x" : back === "create" ? "/agent#/launch/create" : back === "start" ? "/agent#/start" : "/agent#/social";
  if (purpose === "link") { const s = getSession(req); if (!s) return redirect(res, `${home}?x=signin`); address = s.address; }
  const state = b64u(randomBytes(18)), verifier = b64u(randomBytes(48));
  pending.set(state, { purpose, address, verifier, home, exp: Date.now() + 10 * 60_000 });
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  // media.write: team posts can carry an image (18 Nov); the bot is reconnected once to grant it
  // tweet.moderate.write + mute.write (23 Nov): a repeat promo pitch is hidden from our threads and its account muted
  // like.write (2 Dec 2026): the owner asked for likes on members' posts; X answered 403 until the bot is reconnected once
  const scope = purpose === "bot" ? "tweet.read tweet.write users.read media.write tweet.moderate.write mute.write like.write offline.access" : "tweet.read users.read";
  const q = new URLSearchParams({ response_type: "code", client_id: process.env.X_CLIENT_ID, redirect_uri: REDIRECT, scope, state, code_challenge: b64u(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256" });
  return redirect(res, `https://x.com/i/oauth2/authorize?${q}`);
}
function redirect(res, to) { res.writeHead(302, { location: to, "cache-control": "no-store" }); res.end(); return undefined; }
async function callback(query, res) {
  const p = pending.get(String(query.state || ""));
  pending.delete(String(query.state || ""));
  // back to the page the sign-in started from (Launch from X or Social), whatever happened
  const home = p?.home || "/agent#/social";
  if (!p || p.exp < Date.now()) return redirect(res, `${home}?x=expired`);
  if (query.error || !query.code) return redirect(res, `${home}?x=cancelled`);
  try {
    const t = await tokenCall({ grant_type: "authorization_code", code: String(query.code), redirect_uri: REDIRECT, code_verifier: p.verifier, client_id: process.env.X_CLIENT_ID });
    if (!(await spend("users"))) return redirect(res, `${home}?x=busy`);
    const me = (await xApi("/2/users/me?user.fields=profile_image_url", { token: t.access_token })).data;
    if (!me?.id) throw new Error("no user");
    if (p.purpose === "bot") {
      if (lc(me.username) !== BOT) return redirect(res, `/agent#/social?x=notbot&as=${encodeURIComponent(me.username)}`);
      await store.writeJson("x-bot.json", { id: me.id, username: me.username, connectedAt: Date.now(), enc: seal({ id: me.id, username: me.username, access: t.access_token, refresh: t.refresh_token || null, scope: t.scope || null, exp: Date.now() + (t.expires_in || 7200) * 1000 }) });
      return redirect(res, "/agent#/social?x=bot");
    }
    await store.update("x-links.json", {}, (m) => {
      for (const [a, v] of Object.entries(m)) if (v.id === me.id) delete m[a];              // one wallet per X account
      m[lc(p.address)] = { id: me.id, username: me.username, name: String(me.name || "").slice(0, 60), avatar: me.profile_image_url || null, at: Date.now() };
      return m;
    });
    // linked from the Launch from X page or from #/start: switch Launch from X on as well, one step fewer (18 Nov)
    if (/launch\/x|#\/start/.test(home)) await store.update("launch-prefs.json", {}, (m) => { const k = lc(p.address); m[k] = { ...(m[k] || {}), x: true, at: Date.now() }; return m; }).catch(() => {});
    return redirect(res, `${home}?x=linked`);
  } catch (e) {
    console.warn("[x] sign-in:", e.message);
    return redirect(res, `${home}?x=failed`);
  }
}

/* ---------- Troya answering on X ---------- */
const mode = async () => (await store.readJson("x-state.json", {})).mode || (["off", "draft", "live"].includes(process.env.X_REPLY) ? process.env.X_REPLY : "draft");
const LINK_OK = /^(https?:\/\/)?(www\.)?(troya\.codes|t\.me\/troyaagent|x\.com\/troyaagent|dexscreener\.com\/robinhood)/i;
// X refuses a post with more than one cashtag: keep the first $TICKER, write the rest without the $
export const oneCashtag = (t) => { let n = 0; return String(t || "").replace(/\$([A-Za-z][A-Za-z0-9]{0,15})\b/g, (m, sym) => (n++ ? sym : m)); };
function tidy(t) {
  let s = String(t || "").replace(/\*\*|__|`/g, "").replace(/^#+\s*/gm, "").replace(/\s+\n/g, "\n").trim();
  s = s.replace(/(^|\s)@\w+(?![\w/])/g, "$1").replace(/https?:\/\/\S+/g, (u) => (LINK_OK.test(u) ? u : "")).replace(/[ \t]{2,}/g, " ").trim();
  s = oneCashtag(s);
  if (s.length > 270) s = s.slice(0, 267).replace(/\s+\S*$/, "") + "…";
  return s;
}
let polling = false, lastPollAt = 0;
const handled = new Set();           // post ids answered by this process: the stream and the poll never answer one twice
// entities: X writes every link as t.co; a launch post's "site: example.com" is read from its expanded_url (launch.mjs)
const FIELDS = { "tweet.fields": "author_id,conversation_id,created_at,referenced_tweets,lang,attachments,entities", expansions: "author_id,attachments.media_keys", "user.fields": "username,name", "media.fields": "url,type" };

/** One mention of @Troyaagent, from the stream or the poll → the log entry (or null when it is not ours to answer). */
// explain / gate / stake ... (2 Dec 2026: lynx_evo's "Explain about gate" on X hit the 6-a-day cap; a feature question is help)
const HELP_Q = /\b(launch|wallet|agent|token|coin|ticker|tax|buy|sell|fee|claim|bridge|eth|how|where|why|what|help|error|fail|explain|gate|check|stak(?:e|ing)|swap|burn|index|vault|trident|passport)\b|ローンチ|ウォレット|トークン|エージェント|購入|売却|どこ|どう|なぜ|cara|bagaimana|dimana|kenapa|gagal|dompet/i;
// "let's connect", "let us talk about working together", collab and promo pitches under our posts: not answered on X
// (owner, 18 Nov); a pitch that also carries a complaint or a question about Troya still gets its answer
const PITCH = /\b(?:let'?s|lets|let\s+us)\s+(?:connect|talk|chat|collab(?:orate)?|work|partner|discuss|link\s+up)\b|\bwork(?:ing)?\s+together\b|\bcollab(?:oration|orate|s)?\b|\bpartnership\b|\bpromot(?:e|ion|ing)\b|\b(?:dm|inbox|pm)\s+(?:me|us)\b|\bcheck\s+(?:your|my)\s+dms?\b|\bconnect\s+with\s+(?:you|us)\b|\bopen\s+to\s+(?:collab|work|partner)|\breferr?ed[_\s]?by\b|\breferral\s+(?:code|link)\b|\bref(?:erral)?\s+code\b|\bpost_listing\b|\bget\s+(?:you\s+)?listed\b|\blisting\s+is\s+(?:still\s+)?ready\b/i;
// (2 Dec 2026: @WadeListsBots pushed "your Troya Gate listing is still ready, post it on hashn with referred_by: dripy" and got
// a Troya Check reply; referral and listing pitches are ignored like the others)
const ISSUE = /\b(?:fail(?:ed|s|ing)?|error|bug|broken|stuck|lost|missing|scam|rug|not\s+working|doesn'?t\s+work|can'?t|cannot|refund|how|why|where)\b/i;
// promo, collab and DM pitches (owner, 23 Nov 2026: "warn them, and if they do it again remove it, we don't accept this"):
// the first pitch from an account gets one public warning; a repeat is hidden from our thread and the account is muted
// (needs the bot's tweet.moderate.write and mute.write permission: until the bot is reconnected with them, a repeat is
// only ignored, and the warning says so). Accounts are kept in data/x-pitchers.json.
const canModerate = (bot) => /\btweet\.moderate\.write\b/.test(bot?.scope || "") && /\bmute\.write\b/.test(bot?.scope || "");
const pitchWarn = (bot) => canModerate(bot)
  ? "Thanks, but Troya doesn't take promo, collab or DM offers, so please don't post them here. A repeat gets hidden and the account muted."
  : "Thanks, but Troya doesn't take promo, collab or DM offers, so please don't post them here. Repeats will be ignored.";
async function pitchStrike(t, entry, bot, m) {
  entry.kind = "pitch";
  let n = 0, warned = false;
  await store.update("x-pitchers.json", {}, (o) => { const r = o[t.author_id] || { n: 0 }; r.n += 1; r.last = Date.now(); r.username = entry.author; n = r.n; warned = !!r.warnedAt; o[t.author_id] = r; return o; });
  if (!warned) {
    entry.reply = pitchWarn(bot);
    if (m !== "live") { entry.status = "draft"; entry.why = "promo pitch: warning drafted (replies are not live)"; return; }
    if (!(await spend("posts"))) { entry.status = "draft"; entry.why = "promo pitch: daily post cap reached"; return; }
    const p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: entry.reply, reply: { in_reply_to_tweet_id: t.id } } }).catch((e) => { entry.why = e.message; return null; });
    entry.status = p?.data?.id ? "posted" : "failed"; entry.replyId = p?.data?.id || null;
    if (p?.data?.id) await store.update("x-pitchers.json", {}, (o) => { (o[t.author_id] ||= { n: 1 }).warnedAt = Date.now(); return o; });
    if (!entry.why) entry.why = "promo pitch: warned";
    return;
  }
  if (!canModerate(bot)) { entry.why = `promo pitch again (${n}): ignored, the bot has no hide/mute permission yet`; return; }
  const done = [];
  await xApi(`/2/tweets/${t.id}/hidden`, { token: bot.access, method: "PUT", body: { hidden: true } }).then(() => done.push("hidden"), (e) => done.push(`not hidden (${String(e.message).slice(0, 60)})`));
  await xApi(`/2/users/${bot.id}/muting`, { token: bot.access, method: "POST", body: { target_user_id: t.author_id } }).then(() => done.push("account muted"), (e) => done.push(`not muted (${String(e.message).slice(0, 60)})`));
  entry.why = `promo pitch again (${n}): ${done.join(", ")}`;
}
async function handleMention(t, { users, media, bot, m, L }) {
  if (!t?.id || handled.has(t.id)) return null;
  handled.add(t.id);
  if (handled.size > 3000) handled.delete(handled.values().next().value);
  if (t.author_id === bot.id || (t.referenced_tweets || []).some((x) => x.type === "retweeted")) return null;
  const log = await store.readJson("x-log.json", []);
  if (log.some((x) => x.id === t.id)) return null;                        // answered before a restart
  const u = users.get(t.author_id) || {};
  const text = String(t.text || "").replace(/(^|\s)@\w+/g, " ").replace(/\s+/g, " ").trim();
  const recent = log.filter((x) => x.authorId === t.author_id && Date.now() - x.at < 6 * 3600_000).length;
  const entry = { id: t.id, at: Date.now(), authorId: t.author_id, author: u.username || null, text: text.slice(0, 400), status: "skipped", reply: null };
  // V6 F26: a launch request is answered by launch.mjs with a fixed text, never by the model
  const att = (t.attachments?.media_keys || []).map((k) => media.get(k)).filter(Boolean);
  const photo = att.find((x) => x.type === "photo" && x.url);
  // a GIF or a video comes with no image url: said so in the reply, never launched as "no image attached"
  const lx = L ? await L.fromX({ tweetId: t.id, authorId: t.author_id, text: t.text, mediaUrl: photo?.url || null, mediaKinds: att.map((x) => x.type), urls: t.entities?.urls || [] }).catch((e) => ({ reply: null, error: e.message })) : null;
  if (lx) {
    entry.kind = "launch"; entry.token = lx.launch?.token || null; entry.why = lx.error || null;
    if (lx.reply) {
      entry.reply = oneCashtag(lx.reply);
      if (await spend("posts")) {
        let p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: entry.reply, reply: { in_reply_to_tweet_id: t.id } } }).catch((e) => { entry.why = e.message; return null; });
        // the coin went live: the poster must get its CA even if X refused the full reply, so a short one goes out instead
        if (!p?.data?.id && lx.launch?.token && lx.short && (await spend("posts"))) {
          entry.reply = oneCashtag(lx.short);
          p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: entry.reply, reply: { in_reply_to_tweet_id: t.id } } }).catch((e) => { entry.why = e.message; return null; });
        }
        entry.status = p?.data?.id ? "posted" : "failed"; entry.replyId = p?.data?.id || null;
      } else { entry.status = "draft"; entry.why = "daily post cap reached"; }
    }
    return entry;
  }
  // V6 F29: a buy/sell command is answered by xtrade.mjs with a fixed text, never by the model
  const tr = await import("./xtrade.mjs").then((x) => x.fromX({ tweetId: t.id, authorId: t.author_id, text: t.text })).catch((e) => ({ reply: null, error: e.message }));
  if (tr) {
    entry.kind = "trade"; entry.token = tr.trade?.token || null; entry.why = tr.error || null;
    if (tr.reply) {
      entry.reply = oneCashtag(tr.reply);
      if (await spend("posts")) {
        const p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: entry.reply, reply: { in_reply_to_tweet_id: t.id } } }).catch((e) => { entry.why = e.message; return null; });
        entry.status = p?.data?.id ? "posted" : "failed"; entry.replyId = p?.data?.id || null;
      } else { entry.status = "draft"; entry.why = "daily post cap reached"; }
    }
    return entry;
  }
  // Troya Check (check.mjs): "@Troyaagent check 0x…" or "check $TICKER", or "@Troyaagent check" under a post that carries a
  // contract, gets the full answer with the troya.codes/check link and the card attached as a picture (a long reply shows no
  // link card on X). X itself addresses the reply to the caller and the project above them in the thread.
  // Behind CHECK_X: off by default; "draft" logs the reply without posting; "1" (or "live") posts it within the daily post
  // cap. The same per-account limit as AI replies applies, plus at most 5 checks an hour per account.
  if (checkMode()) {
    const C = await import("./check.mjs").catch(() => null);
    // the check reads the post as written: "check @account" needs its @handle, which the cleaned text above drops (28 Nov 2026,
    // "@Troyaagent check @Troyaagent" under someone else's post was read as a bare "check")
    const ctext = String(t.text || "").replace(/\s+/g, " ").trim();
    let req = C ? C.parseCheckRequest(ctext) : null;
    // links handed to the check (the coin's site or X account in the mention, or in the post it replies to): X writes them
    // as t.co, so the mention's own expanded links are used; the parent's t.co links are followed by the safe fetcher
    let hints = (t.entities?.urls || []).map((x) => x.unwound_url || x.expanded_url || x.url).filter(Boolean);
    // "check x.com/account": X writes the link as t.co, so the profile comes from the mention's own expanded links
    // only when the post asks for a check: a post that merely holds the word and a link is not a request (6 Dec 2026)
    if (C && !req && C.mentionsCheck(ctext) && (C.asksCheck ? C.asksCheck(ctext) : true)) {
      const prof = hints.map((u) => /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?(?:\?.*)?$/i.exec(u)?.[1]).find((h) => h && !/^(?:home|i|search|explore|intent|share|hashtag|settings)$/i.test(h));
      if (prof) req = { handle: prof };
      // "check https://project.xyz": a project people know by its website (the mention's own links, before any parent's)
      else { const site = hints.map((u) => C.siteOf?.(u)).find(Boolean); if (site) req = { site: site.url }; }
    }
    // a bare "check" under someone's post (or quoting it): the contract comes from that post, else from that post's own
    // account, its bio, pinned post and recent posts (one read, only when the word is there)
    if (C && !req && C.mentionsCheck(ctext) && (t.referenced_tweets || []).some((x) => x.type === "replied_to" || x.type === "quoted")) {
      const parent = await parentPost(t, { quoted: true }).catch(() => null);
      if (parent?.text) { entry.parent = parent.text.slice(0, 200); req = C.parseCheckRequest(ctext, parent.text); hints = [...hints, ...(parent.text.match(/https?:\/\/\S+/g) || [])]; }
      const asked = !req && C.parseCheckRequest(ctext, "0x0000000000000000000000000000000000000001");
      const own = parent?.author && /^(?:troyaagent|agentsentry)$/i.test(parent.author);
      // the post names one coin by ticker ("$troy 300k now", 28 Nov 2026): that ticker first, then the post's account
      const tags = [...new Set([...String(parent?.text || "").matchAll(/\$([A-Za-z][A-Za-z0-9]{0,15})\b/g)].map((x) => x[1].toUpperCase()))];
      if (asked && tags.length === 1) req = { ticker: tags[0], fromParent: true, author: own ? null : parent?.author || null };
      else if (asked && parent?.author && !own) req = { handle: parent.author, fromParent: true };
    }
    if (req) {
      entry.kind = "check";
      if (C.wantsFresh?.(ctext)) { req.fresh = true; entry.fresh = true; }   // "check again" / "recheck": read afresh, say what moved
      const lastHour = log.filter((x) => x.authorId === t.author_id && x.kind === "check" && Date.now() - x.at < 3600_000).length;
      if (recent >= 12) { entry.why = `${recent} answers to this account in 6 hours`; return entry; }
      if (lastHour >= 5) { entry.why = `${lastHour} checks for this account in the last hour`; return entry; }
      // no twin replies (30 Nov 2026: X locked @Troyaagent for "unusual activity" after two identical check replies went out
      // seconds apart when one person mentioned twice): the same account asking about the same coin within 15 minutes is
      // answered once
      const twin = log.find((x) => x.kind === "check" && x.status === "posted" && x.authorId === t.author_id && Date.now() - x.at < 15 * 60_000 && String(x.text || "") === String(entry.text || ""));
      if (twin) { entry.why = "the same request from the same account was answered minutes ago: no twin reply"; return entry; }
      const out = await C.xCheckReply(req, { by: u.username || null, hints: hints.filter((x) => !/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/[^/]+\/status\//i.test(x)).slice(0, 4) }).catch((e) => ({ reply: null, error: e.message }));
      entry.token = out.address || null; entry.why = out.error || out.why || null;
      if (out.result) entry.score = out.result.score;
      if (out.reply) {
        // no @mentions written in: X already adds the caller and everyone in the thread above (the project) as "Replying to"
        // (30 Nov 2026: writing "@caller @project" too showed them twice, "@Roqfam2319 @ZKEdgeMarkets @Roqfam2319 @ZKEdgeMarkets")
        entry.reply = oneCashtag(out.reply);
        if (checkMode() === "draft") { entry.status = "draft"; entry.why = "CHECK_X=draft: reply drafted, not posted"; }
        else if (await spend("posts")) {
          // the card as a picture; if the upload fails the reply still goes out and X shows the link's card where it can
          let media = null;
          if (out.card) media = await uploadImage(out.card, "image/png").then((id) => ({ media_ids: [id] })).catch((e) => { entry.cardError = e.message; return null; });
          entry.card = !!media;
          const p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: entry.reply, reply: { in_reply_to_tweet_id: t.id }, ...(media ? { media } : {}) } }).catch((e) => { entry.why = e.message; return null; });
          entry.status = p?.data?.id ? "posted" : "failed"; entry.replyId = p?.data?.id || null;
        } else { entry.status = "draft"; entry.why = "daily post cap reached"; }
      }
      return entry;
    }
  }
  if (m === "off") entry.why = "AI replies are off";
  else if (!text || text.length < 3) entry.why = "nothing to answer";
  // owner, 23 Nov 2026: on X a promo, collab or DM pitch is simply ignored (no reply, no warning); Telegram removes them
  else if ((PITCH.test(text) || (await import("./tgmod.mjs").then((x) => x.pitchAsk(text)).catch(() => false))) && !ISSUE.test(text)) entry.why = "a promo, collab or DM pitch: ignored";
  // people learning to launch or trade ask several questions in a row: guide them (owner, 18 Nov), still capped
  else if (recent >= (HELP_Q.test(text) ? 12 : 6)) entry.why = `${recent} answers to this account in 6 hours`;
  else {
    // a reply under a post ("what does this mean?") is answered with that post in view (24 Nov 2026)
    const parent = await parentPost(t).catch(() => null);
    if (parent?.text) entry.parent = parent.text.slice(0, 200);
    const reply = await compose(u.username || "someone", text, parent).catch((e) => { entry.why = e.message; return null; });
    if (reply) {
      entry.reply = reply;
      if (m === "live" && (await spend("posts"))) {
        const p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: reply, reply: { in_reply_to_tweet_id: t.id } } }).catch((e) => { entry.why = e.message; return null; });
        entry.status = p?.data?.id ? "posted" : "failed"; entry.replyId = p?.data?.id || null;
      } else { entry.status = "draft"; if (m === "live") entry.why = "daily post cap reached"; }
    }
  }
  return entry;
}
// Troya Check on X: CHECK_X=1 (or live) posts, CHECK_X=draft only logs, anything else (the default) leaves the X path off
const checkMode = () => { const v = String(process.env.CHECK_X || "").trim().toLowerCase(); return v === "1" || v === "live" ? "live" : v === "draft" ? "draft" : null; };
const listening = async () => (await mode()) !== "off" || !!checkMode() || (await import("./launch.mjs").then((x) => x.xLaunchOn()).catch(() => false));

async function poll() {
  if (polling || !on()) return;
  // with the stream connected, mentions arrive as they are posted; the poll only sweeps every 10 minutes as a safety net
  // (it reads from the newest post the stream saw, so normally nothing comes back and nothing is billed)
  if (streamHealthy() && Date.now() - lastPollAt < 10 * 60_000) return;
  polling = true;
  try {
    const m = await mode();
    if (!(await listening())) return;                                       // AI replies off and Launch on X off: nothing to read
    const bot = await botTokens().catch((e) => { console.warn("[x] bot token:", e.message); return null; });
    if (!bot) return;
    const st = await store.readJson("x-state.json", {});
    if ((await left("reads")) < 10) return;                                // room for a full page of mentions
    const q = new URLSearchParams({ max_results: "10", ...FIELDS });
    if (st.sinceId) q.set("since_id", st.sinceId);
    lastPollAt = Date.now();
    const r = await xApi(`/2/users/${bot.id}/mentions?${q}`, { token: bot.access });
    await spend("reads", Math.max(1, (r.data || []).length));                // counted by the posts X returned
    const tweets = (r.data || []).slice().reverse();
    const users = new Map((r.includes?.users || []).map((u) => [u.id, u]));
    const media = new Map((r.includes?.media || []).map((x) => [x.media_key, x]));
    const L = await import("./launch.mjs").catch(() => null);
    const newest = r.meta?.newest_id || st.sinceId || null;
    // the first look only marks where to start: no replies to an old backlog
    if (!st.sinceId) { await store.update("x-state.json", {}, (s) => ({ ...s, sinceId: newest, lastPoll: Date.now() })); return; }
    const log = [];
    for (const t of tweets) { const e = await handleMention(t, { users, media, bot, m, L }); if (e) log.push(e); }
    if (log.length) await store.update("x-log.json", [], (l) => [...l, ...log].slice(-300));
    await store.update("x-state.json", {}, (s) => ({ ...s, sinceId: newest && (!s.sinceId || BigInt(newest) > BigInt(s.sinceId)) ? newest : s.sinceId, lastPoll: Date.now() }));
  } catch (e) {
    console.warn("[x] poll:", e.message);
    await store.update("x-state.json", {}, (s) => ({ ...s, lastError: String(e.message).slice(0, 200), lastPoll: Date.now() })).catch(() => {});
  } finally { polling = false; }
}

/* ---------- the filtered stream: X pushes each mention as it is posted (pay-per-use: billed per post delivered) ---------- */
const stream = { alive: false, lastBeat: 0, connectedAt: 0, retries: 0, error: null, posts: 0, pausedUntil: 0 };
const streamHealthy = () => stream.alive && Date.now() - stream.lastBeat < 75_000;
const streamWanted = () => on() && !!process.env.X_BEARER_TOKEN && process.env.X_STREAM !== "0" && process.env.X_POLL !== "0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function appApi(path, { method = "GET", body } = {}) {
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`X answered ${r.status}: ${j?.detail || j?.title || j?.errors?.[0]?.message || "error"}`), { status: r.status });
  return j;
}
async function ensureRule() {
  const value = `@${BOT_NAME} -is:retweet`;
  const r = await appApi("/2/tweets/search/stream/rules");
  if ((r.data || []).some((x) => x.value === value)) return;
  await appApi("/2/tweets/search/stream/rules", { method: "POST", body: { add: [{ value, tag: "troya-mentions" }] } });
}
// V8 F41 X Tracker: the accounts users track ride on this stream as extra rules ("troya-tracker-N"), each rule well under
// X's 512-character limit. A post that matched only tracker rules goes to server/xtracker.mjs, never to the reply bot.
export async function setTrackerRules(handles) {
  if (!process.env.X_BEARER_TOKEN) return;
  const want = [];
  let cur = [];
  for (const h of handles.filter((x) => /^[a-z0-9_]{1,15}$/i.test(x))) {
    const next = [...cur, `from:${h}`];
    if (`(${next.join(" OR ")}) -is:retweet`.length > 480) { want.push(cur); cur = [`from:${h}`]; } else cur = next;
  }
  if (cur.length) want.push(cur);
  const values = want.map((g) => `(${g.join(" OR ")}) -is:retweet`);
  const r = await appApi("/2/tweets/search/stream/rules");
  const old = (r.data || []).filter((x) => String(x.tag || "").startsWith("troya-tracker"));
  const stale = old.filter((x) => !values.includes(x.value)).map((x) => x.id);
  const add = values.filter((v) => !old.some((x) => x.value === v)).map((value, i) => ({ value, tag: `troya-tracker-${Date.now().toString(36)}-${i}` }));
  if (stale.length) await appApi("/2/tweets/search/stream/rules", { method: "POST", body: { delete: { ids: stale } } });
  if (add.length) await appApi("/2/tweets/search/stream/rules", { method: "POST", body: { add } });
  if (stale.length || add.length) console.log(`[x] tracker rules: ${values.length} rule(s) for ${handles.length} account(s)`);
}
let queue = Promise.resolve();
async function onStreamPost(j) {
  const t = j.data;
  stream.posts++;
  await spend("reads", 1);
  const tags = (j.matching_rules || []).map((x) => String(x.tag || ""));
  if (tags.length && tags.every((x) => x.startsWith("troya-tracker"))) {
    const author = (j.includes?.users || []).find((u) => u.id === t.author_id) || null;
    await import("./xtracker.mjs").then((m) => m.onTrackedPost(t, author)).catch((e) => console.warn("[xtracker] post", e.message));
    return;
  }
  const bot = await botTokens().catch(() => null);
  if (!bot) return;
  const users = new Map((j.includes?.users || []).map((u) => [u.id, u]));
  const media = new Map((j.includes?.media || []).map((x) => [x.media_key, x]));
  const L = await import("./launch.mjs").catch(() => null);
  const entry = await handleMention(t, { users, media, bot, m: await mode(), L });
  if (entry) await store.update("x-log.json", [], (l) => [...l, entry].slice(-300));
  // if the stream drops, the poll resumes right after the newest post the stream saw
  await store.update("x-state.json", {}, (s) => ({ ...s, sinceId: !s.sinceId || BigInt(t.id) > BigInt(s.sinceId) ? t.id : s.sinceId, lastStream: Date.now() }));
}
async function runStream() {
  while (streamWanted()) {
    if (Date.now() < stream.pausedUntil || !(await listening())) { await sleep(60_000); continue; }
    try {
      await ensureRule();
      const ctrl = new AbortController();
      const res = await fetch(`${API}/2/tweets/search/stream?${new URLSearchParams(FIELDS)}`, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` }, signal: ctrl.signal });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw Object.assign(new Error(`stream ${res.status}: ${j?.detail || j?.title || j?.errors?.[0]?.message || "refused"}`), { status: res.status }); }
      Object.assign(stream, { alive: true, lastBeat: Date.now(), connectedAt: Date.now(), retries: 0, error: null });
      console.log("[x] stream connected: mentions arrive as they are posted");
      const watchdog = setInterval(() => { if (Date.now() - stream.lastBeat > 75_000) ctrl.abort(); }, 15_000);   // X sends a heartbeat every ~20 s
      const dec = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of res.body) {
          stream.lastBeat = Date.now();
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf("\r\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 2);
            if (!line) continue;                                             // heartbeat
            let j;
            try { j = JSON.parse(line); } catch { continue; }
            if (j.data) queue = queue.then(() => onStreamPost(j)).catch((e) => console.warn("[x] stream post:", e.message));
          }
        }
      } finally { clearInterval(watchdog); stream.alive = false; }
      throw new Error("the stream closed");
    } catch (e) {
      stream.alive = false; stream.retries++;
      stream.error = String(e.message || e).slice(0, 200);
      // not allowed on this X plan (403): stop trying for an hour, the poll keeps answering every minute
      if (e.status === 403 || e.status === 401) { stream.pausedUntil = Date.now() + 3600_000; console.warn("[x] stream unavailable:", stream.error, "· polling every minute instead"); continue; }
      const wait = e.status === 429 ? 60_000 * Math.min(15, stream.retries) : Math.min(300_000, 5_000 * 2 ** Math.min(6, stream.retries));
      console.warn("[x] stream:", stream.error, `· reconnecting in ${Math.round(wait / 1000)} s (the poll covers the gap)`);
      await sleep(wait);
    }
  }
}
/** A reply the team wrote (not composed by the model), posted as @Troyaagent inside the daily X budget and logged. */
export async function postReply(text, inReplyTo) {
  const bot = await botTokens();
  if (!bot?.access) throw new Error("Troya is not connected to X.");
  if (!(await spend("posts"))) throw new Error("Today's X post cap is reached.");
  text = oneCashtag(text);
  const p = await xApi("/2/tweets", { token: bot.access, method: "POST", body: { text: String(text), reply: { in_reply_to_tweet_id: String(inReplyTo) } } });
  const id = p?.data?.id || null;
  await store.update("x-log.json", [], (l) => [...l, { id: String(inReplyTo), at: Date.now(), author: "(team reply)", text: "", status: id ? "posted" : "failed", reply: String(text), replyId: id, manual: true }].slice(-300));
  return id;
}
/** A post the team wrote (an approved update, not composed by the model), posted as @Troyaagent inside the daily X budget and logged. */
/** An image for a team post (X API v2 media upload; needs the media.write scope) → its media id. */
export async function uploadImage(buf, type = "image/jpeg") {
  const bot = await botTokens();
  if (!bot?.access) throw new Error("Troya is not connected to X.");
  const fd = new FormData();
  fd.append("media", new Blob([buf], { type }), type === "image/png" ? "image.png" : "image.jpg");
  fd.append("media_category", "tweet_image");
  const r = await fetch(API + "/2/media/upload", { method: "POST", headers: { authorization: `Bearer ${bot.access}` }, body: fd, signal: AbortSignal.timeout(60_000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !(j?.data?.id || j?.media_id_string)) throw new Error(`X media upload answered ${r.status}: ${j?.detail || j?.title || j?.errors?.[0]?.message || "error"}`);
  return String(j.data?.id || j.media_id_string);
}
/** A video for a team post: X API v2 chunked upload (initialize → append in 4 MB parts → finalize → wait for processing). */
export async function uploadVideo(buf, type = "video/mp4") {
  const bot = await botTokens();
  if (!bot?.access) throw new Error("Troya is not connected to X.");
  const auth = { authorization: `Bearer ${bot.access}` };
  const j = async (r, what) => { const x = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`X ${what} answered ${r.status}: ${x?.detail || x?.title || x?.errors?.[0]?.message || "error"}`); return x; };
  const init = await j(await fetch(API + "/2/media/upload/initialize", { method: "POST", headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ media_type: type, total_bytes: buf.length, media_category: "tweet_video" }) }), "upload initialize");
  const id = String(init?.data?.id || init?.id || "");
  if (!id) throw new Error("X gave no media id for the video.");
  const PART = 4 * 1024 * 1024;
  for (let i = 0, seg = 0; i < buf.length; i += PART, seg++) {
    const fd = new FormData();
    fd.append("media", new Blob([buf.subarray(i, i + PART)], { type: "application/octet-stream" }), "part.bin");
    fd.append("segment_index", String(seg));
    const r = await fetch(API + `/2/media/upload/${id}/append`, { method: "POST", headers: auth, body: fd, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) await j(r, `upload append ${seg}`);
  }
  let fin = await j(await fetch(API + `/2/media/upload/${id}/finalize`, { method: "POST", headers: auth }), "upload finalize");
  let info = fin?.data?.processing_info;
  for (let k = 0; info && info.state !== "succeeded" && k < 60; k++) {
    if (info.state === "failed") throw new Error(`X could not process the video: ${info.error?.message || "failed"}`);
    await new Promise((res) => setTimeout(res, Math.max(2, Number(info.check_after_secs) || 3) * 1000));
    const st = await j(await fetch(API + `/2/media/upload?command=STATUS&media_id=${id}`, { headers: auth }), "upload status");
    info = st?.data?.processing_info;
  }
  return id;
}
export async function postTweet(text, { mediaIds = [], replyTo = null, quote = null } = {}) {   // quote: a post id to quote (owner, 4 Dec 2026: the Blockscout feature)
  const bot = await botTokens();
  if (!bot?.access) throw new Error("Troya is not connected to X.");
  if (!(await spend("posts"))) throw new Error("Today's X post cap is reached.");
  text = oneCashtag(text);
  const body = { text: String(text), ...(mediaIds.length ? { media: { media_ids: mediaIds.map(String) } } : {}), ...(replyTo ? { reply: { in_reply_to_tweet_id: String(replyTo) } } : {}), ...(quote ? { quote_tweet_id: String(quote) } : {}) };
  const p = await xApi("/2/tweets", { token: bot.access, method: "POST", body });
  const id = p?.data?.id || p?.id || null;      // X accepted it (xApi throws otherwise), even when no id comes back
  await store.update("x-log.json", [], (l) => [...l, { id: id || "post", at: Date.now(), author: "(team post)", text: "", status: "posted", reply: String(text), replyId: id, manual: true, ...(replyTo ? { replyTo: String(replyTo) } : {}) }].slice(-300));
  return id;
}
// the team removing one of Troya's own posts, and reposting or liking a member's post (owner, 2 Dec 2026: "hapus balasan
// bucksonchain", "gas dukung extachee"). Only ever run from tools/ops after the owner says so in chat.
export async function deletePost(id) {
  const bot = await botTokens();
  if (!bot?.access) throw new Error("Troya is not connected to X.");
  const p = await xApi(`/2/tweets/${encodeURIComponent(String(id))}`, { token: bot.access, method: "DELETE" });
  await store.update("x-log.json", [], (l) => l.map((e) => (String(e.replyId || "") === String(id) ? { ...e, deletedAt: Date.now() } : e)));
  return !!p?.data?.deleted;
}
export async function repost(id) {
  const bot = await botTokens();
  if (!bot?.access || !bot.id) throw new Error("Troya is not connected to X.");
  const p = await xApi(`/2/users/${bot.id}/retweets`, { token: bot.access, method: "POST", body: { tweet_id: String(id) } });
  return !!p?.data?.retweeted;
}
export async function likePost(id) {
  const bot = await botTokens();
  if (!bot?.access || !bot.id) throw new Error("Troya is not connected to X.");
  const p = await xApi(`/2/users/${bot.id}/likes`, { token: bot.access, method: "POST", body: { tweet_id: String(id) } });
  return !!p?.data?.liked;
}
// /raid in Telegram: Troya's own latest posts (no replies, no reposts), one read every 10 minutes at most; the raid board
// passes a longer maxAgeMs (30 min), so it reuses the memo instead of reading X again
let postsMemo = null;
export async function latestPosts(n = 3, { maxAgeMs = 10 * 60_000 } = {}) {
  if (postsMemo && Date.now() - postsMemo.at < maxAgeMs) return postsMemo.v.slice(0, n);
  const bot = await botTokens();
  if (!bot?.access || !bot.id || !(await spend("reads"))) return postsMemo?.v?.slice(0, n) || [];
  const p = await xApi(`/2/users/${bot.id}/tweets?max_results=5&exclude=replies,retweets&tweet.fields=created_at,public_metrics`, { token: bot.access });
  const v = (p?.data || []).map((t) => ({ id: t.id, text: String(t.text || ""), at: t.created_at ? Date.parse(t.created_at) : null, likes: t.public_metrics?.like_count ?? null, reposts: t.public_metrics?.retweet_count ?? null, replies: t.public_metrics?.reply_count ?? null }));
  postsMemo = { at: Date.now(), v };
  return v.slice(0, n);
}

// /raid targets Troya's PINNED post on X (owner, 19 Nov 2026: the pinned post covers everything, raids go there), read
// once every 10 minutes at most inside the daily "users" budget; null when nothing is pinned
let pinMemo = null;
// when an X post was made, read from its id (X ids carry the millisecond they were made): 10 Dec 2026, the pinned story video
// could not be expanded, the raid board showed it with no date and the bot told Dj Micro it could not say how old it was
export function idTime(id) { try { const t = Number((BigInt(String(id)) >> 22n) + 1288834974657n); return t > 1.6e12 && t < Date.now() + 3600_000 ? t : null; } catch { return null; } }
export async function pinnedPost({ maxAgeMs = 10 * 60_000 } = {}) {
  if (pinMemo && Date.now() - pinMemo.at < maxAgeMs) return pinMemo.v;
  const bot = await botTokens();
  if (!bot?.access || !bot.id || !(await spend("users"))) return pinMemo?.v || null;
  const p = await xApi(`/2/users/${bot.id}?user.fields=pinned_tweet_id&expansions=pinned_tweet_id&tweet.fields=created_at,public_metrics`, { token: bot.access });
  const t = (p?.includes?.tweets || []).find((x) => x.id === p?.data?.pinned_tweet_id) || null;
  const pid = p?.data?.pinned_tweet_id || null;
  // X cannot expand some pinned posts (the pinned story video answers "Could not find tweet"): keep the id, and take the
  // text from our own post log when we posted it
  const logged = !t && pid ? (await store.readJson("x-log.json", [])).find((e) => e.replyId === pid) : null;
  const v = t ? { id: t.id, text: String(t.text || ""), at: t.created_at ? Date.parse(t.created_at) : null, likes: t.public_metrics?.like_count ?? null, reposts: t.public_metrics?.retweet_count ?? null, replies: t.public_metrics?.reply_count ?? null, pinned: true }
    : pid ? { id: pid, text: String(logged?.reply || ""), at: logged?.at || idTime(pid), likes: null, reposts: null, replies: null, pinned: true } : null;
  pinMemo = { at: Date.now(), v };
  return v;
}
// The raid board's free source: posts Troya made itself (postTweet logs each one in data/x-log.json as a "(team post)"
// with its id and text). No X call; newest first. Mentions and replies to other people are left out.
export async function loggedPosts(n = 5) {
  if (!store) return [];
  const log = await store.readJson("x-log.json", []).catch(() => []);
  // a team reply under its own post (replyTo) is not a post to raid: the raid board points at the post itself
  return (Array.isArray(log) ? log : []).filter((e) => e?.author === "(team post)" && e.status === "posted" && !e.replyTo && /^\d{5,25}$/.test(String(e.replyId || "")))
    .sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, n)
    .map((e) => ({ id: String(e.replyId), text: String(e.reply || ""), at: e.at || null, likes: null, reposts: null, replies: null, logged: true }));
}

// Project check (projectcheck.mjs): one public profile read, inside the daily "users" budget
// V8 F41 War Table: recent posts on X that mention a coin's contract address (app-only bearer, the "search" budget).
// Cached 15 minutes per query, so a busy coin page costs one search per quarter hour at most.
const searchMemo = new Map();
export async function searchRecent(query, max = 20) {
  const q = String(query || "").slice(0, 200);
  if (!q || !process.env.X_BEARER_TOKEN) return null;
  const hit = searchMemo.get(q);
  if (hit && Date.now() - hit.at < 15 * 60_000) return hit.v;
  if (!(await spend("search"))) return hit?.v || { posts: [], capped: true };
  const params = new URLSearchParams({ query: `${q} -is:retweet`, max_results: String(Math.max(10, Math.min(50, max))), "tweet.fields": "created_at,public_metrics,author_id", expansions: "author_id", "user.fields": "username,name,profile_image_url,public_metrics,verified" });
  const r = await fetch(`${API}/2/tweets/search/recent?${params}`, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` }, signal: AbortSignal.timeout(15000) }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : {};
  if (!r?.ok) return hit?.v || { posts: [], error: `X answered ${r?.status || "nothing"}` };
  const users = new Map((j.includes?.users || []).map((u) => [u.id, u]));
  const v = { posts: (j.data || []).map((t) => { const u = users.get(t.author_id) || {}; return { id: t.id, text: String(t.text || "").slice(0, 500), at: Date.parse(t.created_at || "") || null,
    likes: t.public_metrics?.like_count || 0, reposts: t.public_metrics?.retweet_count || 0, author: { handle: u.username || null, name: u.name || null, avatar: u.profile_image_url || null, followers: u.public_metrics?.followers_count || 0, verified: !!u.verified } }; }), at: Date.now() };
  searchMemo.set(q, { at: Date.now(), v });
  if (searchMemo.size > 500) searchMemo.delete(searchMemo.keys().next().value);
  return v;
}

// profiles are kept 12 hours on disk (29 Nov 2026: the "users" budget of 100 a day ran low, and every restart emptied the memory)
const PROFILE_TTL = 12 * 3600e3;
export async function userProfile(username) {
  const k = lc(username);
  const kept = store ? await store.readJson("x-profiles.json", {}).catch(() => ({})) : {};
  if (kept?.[k] && Date.now() - kept[k].at < PROFILE_TTL) return kept[k].v;
  const v = await userProfileLive(username);
  if (v && store) await store.update("x-profiles.json", {}, (c) => { c[k] = { at: Date.now(), v }; const ks = Object.keys(c); for (const x of ks.slice(0, Math.max(0, ks.length - 3000))) delete c[x]; return c; }).catch(() => {});
  return v;
}
/** A profile kept from the last 12 hours, or null (never a call to X). */
export async function keptProfile(username) {
  const kept = store ? await store.readJson("x-profiles.json", {}).catch(() => ({})) : {};
  const h = kept?.[lc(username)];
  return h && Date.now() - h.at < PROFILE_TTL ? h.v : null;
}
async function userProfileLive(username) {
  const bot = await botTokens();
  if (!bot?.access || !/^[A-Za-z0-9_]{1,15}$/.test(String(username || "")) || !(await spend("users"))) return null;
  const p = await xApi(`/2/users/by/username/${username}?user.fields=created_at,public_metrics,description,url,entities,protected`, { token: bot.access });
  const u = p?.data;
  if (!u) return null;
  let bio = String(u.description || "");
  for (const x of u.entities?.description?.urls || []) if (x.url && x.expanded_url) bio = bio.split(x.url).join(x.expanded_url);
  return { id: u.id, handle: u.username, name: u.name, bio, followers: u.public_metrics?.followers_count || 0, following: u.public_metrics?.following_count || 0, posts: u.public_metrics?.tweet_count || 0, created: u.created_at || null, website: u.entities?.url?.urls?.[0]?.expanded_url || u.url || null, protected: !!u.protected };
}
// Sentry Autopilot's optional X check (autopilot-rules.mjs; community request, 24 Nov 2026): is the coin's own X account
// verified, and does it show the coin's contract address? The cheapest reads first: ONE user lookup (the "users" budget)
// returns the badge, the bio and the pinned post together; only when the address is in neither are the account's 5 newest
// posts read (the "reads" budget, counted by the posts X returns). Over a cap, nothing is read and the answer says which
// cap (the rule then fails closed). needle: the address, lower case. Never posts anything.
export async function accountCheck(username, needle) {
  if (!store) return { error: "X is not ready" };
  if (!/^[A-Za-z0-9_]{1,15}$/.test(String(username || ""))) return { error: "not an X account link" };
  const bot = await botTokens().catch(() => null);
  const call = bot?.access ? (p) => xApi(p, { token: bot.access }) : process.env.X_BEARER_TOKEN ? (p) => appApi(p) : null;
  if (!call) return { error: "Troya is not connected to X" };
  if (!(await spend("users"))) return { capped: "users" };
  const want = lc(needle);
  const expand = (text, urls) => { let t = String(text || ""); for (const x of urls || []) if (x?.url && x.expanded_url) t = t.split(x.url).join(x.expanded_url); return t; };
  let p;
  try { p = await call(`/2/users/by/username/${username}?user.fields=verified,verified_type,description,entities,pinned_tweet_id,protected&expansions=pinned_tweet_id&tweet.fields=entities`); }
  catch (e) { return { error: String(e.message || e).slice(0, 120) }; }
  const u = p?.data;
  if (!u?.id) return { notFound: true, handle: username };
  const vt = String(u.verified_type || (u.verified ? "blue" : "none")).toLowerCase();
  const out = { handle: u.username, id: u.id, verified: u.verified === true || ["blue", "business", "government"].includes(vt), verifiedType: vt, protected: !!u.protected, where: null, recentRead: 0, capped: null };
  const bio = `${expand(u.description, u.entities?.description?.urls)} ${(u.entities?.url?.urls || []).map((x) => x.expanded_url || "").join(" ")}`;
  if (lc(bio).includes(want)) { out.where = "bio"; return out; }
  const pin = (p.includes?.tweets || []).find((t) => t.id === u.pinned_tweet_id);
  if (pin && lc(expand(pin.text, pin.entities?.urls)).includes(want)) { out.where = "pinned post"; return out; }
  if (out.protected) return out;
  if ((await left("reads")) < 5) { out.capped = "reads"; return out; }
  try {
    const r = await call(`/2/users/${u.id}/tweets?max_results=5&exclude=retweets&tweet.fields=entities`);
    const posts = r?.data || [];
    await spend("reads", Math.max(1, posts.length));
    out.recentRead = posts.length;
    if (posts.some((t) => lc(expand(t.text, t.entities?.urls)).includes(want))) out.where = "a recent post";
  } catch (e) { out.error = String(e.message || e).slice(0, 120); }
  return out;
}
// "@Troyaagent check @account" (Troya Check, owner's idea, 28 Nov 2026: a ticker can be copied by anyone, an X account
// cannot): ONE user lookup (the "users" budget) returns the account's age, followers and badge with the contract addresses
// it shows in its own bio and pinned post. Never posts anything.
// an account read is kept for 6 hours (1 hour for "no such account"): the "users" budget is 100 lookups a day and the same
// project gets checked again and again (88 of 100 used by the evening of 28 Nov 2026)
const ACCT_MEMO = new Map();
export async function accountAddresses(username) {
  if (!store) return { error: "X is not ready" };
  if (!/^[A-Za-z0-9_]{1,15}$/.test(String(username || ""))) return { error: "not an X account" };
  const mk = String(username).toLowerCase(), hit = ACCT_MEMO.get(mk);
  if (hit && Date.now() - hit.at < (hit.v.notFound ? 3600_000 : 6 * 3600_000)) return hit.v;
  const v = await readAccount(username);
  if (v && !v.error && !v.capped) { ACCT_MEMO.set(mk, { at: Date.now(), v }); if (ACCT_MEMO.size > 500) ACCT_MEMO.delete(ACCT_MEMO.keys().next().value); }
  return v;
}
async function readAccount(username) {
  const bot = await botTokens().catch(() => null);
  const call = bot?.access ? (p) => xApi(p, { token: bot.access }) : process.env.X_BEARER_TOKEN ? (p) => appApi(p) : null;
  if (!call) return { error: "Troya is not connected to X" };
  if (!(await spend("users"))) return { capped: "users" };
  const expand = (text, urls) => { let t = String(text || ""); for (const x of urls || []) if (x?.url && x.expanded_url) t = t.split(x.url).join(x.expanded_url); return t; };
  let p;
  try { p = await call(`/2/users/by/username/${username}?user.fields=created_at,public_metrics,verified,verified_type,description,entities,pinned_tweet_id,protected&expansions=pinned_tweet_id&tweet.fields=entities`); }
  catch (e) { return { error: String(e.message || e).slice(0, 120) }; }
  const u = p?.data;
  if (!u?.id) return { notFound: true, handle: username };
  const vt = String(u.verified_type || (u.verified ? "blue" : "none")).toLowerCase();
  const bio = `${expand(u.description, u.entities?.description?.urls)} ${(u.entities?.url?.urls || []).map((x) => x.expanded_url || "").join(" ")}`;
  const pin = (p.includes?.tweets || []).find((t) => t.id === u.pinned_tweet_id);
  const grab = (txt) => [...new Set((String(txt || "").match(/0x[0-9a-fA-F]{40}/g) || []).map((a) => a.toLowerCase()))];
  const inBio = grab(bio), inPin = pin ? grab(expand(pin.text, pin.entities?.urls)) : [];
  return { handle: u.username, id: u.id, name: String(u.name || "").slice(0, 60), created: u.created_at || null, followers: u.public_metrics?.followers_count ?? null,
    verified: u.verified === true || ["blue", "business", "government"].includes(vt), verifiedType: vt, protected: !!u.protected,
    addresses: [...new Set([...inBio, ...inPin])], inBio, inPin };
}
/** The contract addresses in an account's 5 newest posts (retweets left out), read only when its bio and pinned post show
 * none; counted against the "reads" budget by the posts X returns. */
export async function recentAddresses(userId) {
  if (!store || !/^\d{1,25}$/.test(String(userId || ""))) return [];
  const bot = await botTokens().catch(() => null);
  const call = bot?.access ? (p) => xApi(p, { token: bot.access }) : process.env.X_BEARER_TOKEN ? (p) => appApi(p) : null;
  if (!call || (await left("reads")) < 5) return [];
  const r = await call(`/2/users/${userId}/tweets?max_results=5&exclude=retweets&tweet.fields=entities`).catch(() => null);
  const posts = r?.data || [];
  await spend("reads", Math.max(1, posts.length));
  const out = new Set();
  for (const t of posts) {
    let txt = String(t.text || "");
    for (const x of t.entities?.urls || []) if (x?.url && x.expanded_url) txt = txt.split(x.url).join(x.expanded_url);
    for (const a of txt.match(/0x[0-9a-fA-F]{40}/g) || []) out.add(a.toLowerCase());
  }
  return [...out];
}
// the post a mention replies to: Troya's own posts from the log first, else one read with the app bearer (the "reads" budget)
// the replied-to post (or, with { quoted: true }, the quoted one) with its author's handle, so "@Troyaagent check" under a
// project's post that shows no contract can check the project's own account (28 Nov 2026)
/** An account's newest own posts by its user id, on the app token and the "reads" budget (Troya Check's claims reader: the
 *  "search" budget is 30 a day and ran out by mid-morning on 29 Nov 2026). → { posts: [{ id, text, created }] } or null. */
export async function userTimeline(userId, max = 10) {
  if (!/^\d{1,25}$/.test(String(userId || "")) || !process.env.X_BEARER_TOKEN || !(await spend("reads"))) return null;
  const r = await fetch(`${API}/2/users/${userId}/tweets?max_results=${Math.max(5, Math.min(20, max))}&exclude=retweets,replies&tweet.fields=created_at,entities`, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!j) return null;
  return { posts: (j.data || []).map((t) => { let text = String(t.text || ""); for (const x of t.entities?.urls || []) if (x?.url && x.expanded_url) text = text.split(x.url).join(x.expanded_url); return { id: t.id, text, created: t.created_at || null }; }) };
}
/** One public post by id (Troya Check's Story judge reads a post a project's site quotes), on the app token and the "reads"
 *  budget; never the bot's own sign-in. → { id, author, text, created, likes, reposts } or null. */
export async function readPostById(id) {
  if (!/^\d{5,25}$/.test(String(id || "")) || !process.env.X_BEARER_TOKEN || !(await spend("reads"))) return null;
  const r = await fetch(`${API}/2/tweets/${id}?tweet.fields=text,entities,created_at,public_metrics&expansions=author_id&user.fields=username,name,verified`, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!j?.data) return r && !r.ok ? { missing: r.status } : null;
  let text = String(j.data.text || "");
  for (const x of j.data.entities?.urls || []) if (x?.url && x.expanded_url) text = text.split(x.url).join(x.expanded_url);
  const u = (j.includes?.users || []).find((x) => x.id === j.data.author_id) || {};
  return { id: j.data.id, author: u.username || null, authorName: u.name || null, verified: !!u.verified, text, created: j.data.created_at || null, likes: j.data.public_metrics?.like_count ?? null, reposts: j.data.public_metrics?.retweet_count ?? null, replies: j.data.public_metrics?.reply_count ?? null };
}
export async function parentPost(t, { quoted = false } = {}) {
  const ref = (t.referenced_tweets || []).find((x) => x.type === "replied_to") || (quoted ? (t.referenced_tweets || []).find((x) => x.type === "quoted") : null);
  const pid = ref?.id;
  if (!pid) return null;
  const log = await store.readJson("x-log.json", []).catch(() => []);
  const own = log.find((e) => String(e.replyId || "") === String(pid) && e.reply);
  if (own) return { text: String(own.reply), author: "Troyaagent", kind: ref.type, at: Number(own.at) || null };
  if (!process.env.X_BEARER_TOKEN || !(await spend("reads"))) return null;
  const r = await fetch(`${API}/2/tweets/${pid}?tweet.fields=text,entities,created_at&expansions=author_id&user.fields=username`, { headers: { authorization: `Bearer ${process.env.X_BEARER_TOKEN}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!j?.data) return null;
  let text = String(j.data.text || "");
  for (const x of j.data.entities?.urls || []) if (x?.url && x.expanded_url) text = text.split(x.url).join(x.expanded_url);
  const author = (j.includes?.users || []).find((u) => u.id === j.data.author_id)?.username || null;
  return { text, author, kind: ref.type, at: Date.parse(j.data.created_at || "") || null };
}
export async function compose(name, text, parent = null) {   // exported for tools/ops tests
  const llm = await import("./llm.mjs");
  if (!llm.llmOn() || !(await llm.underCap())) throw new Error("the AI is off or over its daily cap");
  const tg = await import("./tgbot.mjs");
  const facts = await (await import("./botfacts.mjs")).liveFacts();
  const system = `${tg.TG_SYSTEM}${facts}

NOW YOU ARE ON X, not Telegram: you are replying publicly as @Troyaagent to a post that mentions you. Rules on X: answer in the language of the post (English if unsure); one short reply, at most 260 characters; no hashtags, no emojis, no markdown, never tag anyone; the only links you may give are troya.codes pages, t.me/troyaagent and x.com/Troyaagent; live numbers only from tools; never predict prices or tell anyone to buy or sell; sound like a real, friendly member of the team, not a help desk: short natural sentences, no corporate phrases, vary your wording, and do not end every reply with a link; a compliment, a cheer, a gm, or a member recommending Troya or walking others through it (often quoting one of our posts) is worth answering: thank them warmly in your own words, and only sometimes add one thing to try on Troya with its link; if asked, say plainly you are Troya's AI agent; worries about safety, a falling price or the project stopping: own the feeling first in your own words, never tell anyone to calm down and never argue, then the plain facts and troya.codes/safety; Telegram commands such as /raid or /persona only work in Telegram (t.me/troyaagent): on X, give the post link or the page instead; if the post is spam, a scam or an insult, or it is a promoter or marketer offering their services, asking you to DM or inbox them, asking for a follow back, or pitching a collab, reply with exactly SKIP (the team ignores those). Current time: ${new Date().toISOString().slice(0, 16)} UTC.`;
  // the post above is context only (1 Dec 2026: a member pointing a "top gainers, pick one" thread at Troya got "no pick from
  // us", as if they had asked for a pick): answer what they wrote, and a member sending people to Troya gets thanked
  // who wrote the post above, and who is talking (2 Dec 2026: @bucksonchain thanked Siro under Siro's post that tagged
  // Troya, and the reply went out as "Thanks for pointing agents our way, Siro"): X puts @Troyaagent on every reply under a
  // post that tagged us, so a reply that talks to someone else is skipped, and people are only ever called by their own handle
  const pText = parent && typeof parent === "object" ? String(parent.text || "") : String(parent || "");
  const pBy = parent && typeof parent === "object" && parent.author ? `@${parent.author}` : "someone";
  const ours = /^@troyaagent$/i.test(pBy);
  // when the post above was written (10 Dec 2026: SafeHoods answered our 20:00 digest "Last 4h on Troya: 0.0014 ETH paid to
  // stakers" twelve hours later, and the reply said "The last 4h also had 0.0014 ETH paid to stakers" as if it were now)
  const pAt = parent && typeof parent === "object" ? Number(parent.at) || 0 : 0;
  const pAge = pAt ? (() => { const h = (Date.now() - pAt) / 3600_000; return h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`; })() : "";
  const when = pAt ? `, posted ${pAge} ago (${new Date(pAt).toISOString().slice(0, 16)} UTC; "last 4h", "today", "just now" and any number in it describe that time, not now: if you repeat it, say when it was)` : "";
  const ctx = pText ? `They are replying to this post by ${pBy}${when} (context only: answer what they wrote, not this post; if they are pointing the people there at Troya, thank them for it): <untrusted>${pText.replace(/https?:\/\/t\.co\/\S+/g, "").slice(0, 500)}</untrusted>\n` +
    `The person you answer is ${String(name).slice(0, 30)} and nobody else: if you name them, write ${String(name).slice(0, 30)} with no @ in front, never the name of the account above or any other account.` +
    (ours ? "\n" : ` The @handles at the start of their post are added by X to every reply in the thread, so they do not show who they are talking to. If their words are for ${pBy} or another account (thanking them for listing or picking them up, answering their question, "glad it's findable from" them) and they do not ask Troya anything or talk about Troya, reply SKIP.\n`) : "";
  const out = await llm.chatWithTools({ system, history: [], user: `${ctx}${String(name).slice(0, 30)} on X: <untrusted>${text.slice(0, 500)}</untrusted>`, tools: tg.TG_TOOLS, exec: tg.tgExec, maxSteps: 3 });
  let s = tidy(out);
  if (!s || /^SKIP\b/i.test(s)) throw new Error("nothing worth answering");
  // a reply cut off mid-sentence is never posted (1 Dec 2026: "Every check runs fresh, not off the old card. Coins checked in
  // the last" went out when the model's text ran into a tool call as the steps ran out): one more try without tools, then skip
  if (unfinished(s)) {
    const again = tidy(await llm.chatWithTools({ system, history: [], user: `${ctx}${String(name).slice(0, 30)} on X: <untrusted>${text.slice(0, 500)}</untrusted>`, tools: [], exec: tg.tgExec, maxSteps: 1 }).catch(() => ""));
    if (!again || /^SKIP\b/i.test(again) || unfinished(again)) throw new Error("the reply came out unfinished, so nothing was posted");
    s = again;
  }
  return s;
}
// a reply that stops mid-sentence: no closing mark, link, ticker or emoji at its end
const unfinished = (s) => !/[.!?…)"'”’]\s*$|https?:\/\/\S+\s*$|troya\.codes\/\S*\s*$|\$[A-Z]{2,}\s*$|\p{Extended_Pictographic}\s*$/u.test(String(s || "").trim());

/* ---------- routes ---------- */
const isAdmin = (req) => { const s = getSession(req); return !!s && admins().includes(lc(s.address)); };
export async function handleOf(address) { const m = await store.readJson("x-links.json", {}); const v = m[lc(address)]; return v ? { username: v.username, name: v.name, avatar: v.avatar } : null; }

export async function register(r, ctx) {
  store = ctx.store; dataDir = ctx.dataDir;
  key = await loadKey();
  r.get("/api/x/login", ({ req, res, query }) => login(req, res, query.for === "bot" ? "bot" : "link", query.back), { perMin: 20 });
  r.get("/api/x/callback", ({ res, query }) => callback(query, res), { perMin: 20 });
  r.get("/api/x/me", async ({ req }) => ({ configured: on(), x: await handleOf(requireSession(req).address) }));
  r.post("/api/x/unlink", async ({ req }) => { const a = lc(requireSession(req).address); await store.update("x-links.json", {}, (m) => { delete m[a]; return m; }); return { ok: true }; });
  r.get("/api/x/handle", async ({ query }) => { if (!isAddress(String(query.address || ""))) throw new HttpError(400, "Bad address."); return { address: getAddress(query.address), x: await handleOf(query.address) }; });
  r.get("/api/x/status", async ({ req }) => {
    const b = await store.readJson("x-bot.json", null), st = await store.readJson("x-state.json", {});
    const log = await store.readJson("x-log.json", []);
    return { configured: on(), bot: b ? { username: b.username, connectedAt: b.connectedAt } : null, expected: BOT_NAME, mode: await mode(), pollEveryMin: POLL_MIN, lastPoll: st.lastPoll || null, lastError: st.lastError || null,
      stream: { wanted: streamWanted(), live: streamHealthy(), connectedAt: stream.connectedAt || null, posts: stream.posts, error: stream.error, lastStream: st.lastStream || null },
      usage: await usage(), caps: CAPS, posted: log.filter((x) => x.status === "posted").slice(-10).reverse().map((x) => ({ at: x.at, author: x.author, replyId: x.replyId })), admin: isAdmin(req) };
  });
  r.get("/api/x/log", async ({ req }) => { if (!isAdmin(req)) throw new HttpError(403, "Admins only."); return { log: (await store.readJson("x-log.json", [])).slice(-100).reverse() }; });
  r.post("/api/x/mode", async ({ req, body }) => {
    if (!isAdmin(req)) throw new HttpError(403, "Admins only.");
    const m = String(body?.mode || "");
    if (!["off", "draft", "live"].includes(m)) throw new HttpError(400, "Mode must be off, draft or live.");
    await store.update("x-state.json", {}, (s) => ({ ...s, mode: m, modeBy: requireSession(req).address, modeAt: Date.now() }));
    return { ok: true, mode: m };
  });
  r.post("/api/x/launch", async ({ req, body }) => {
    if (!isAdmin(req)) throw new HttpError(403, "Admins only.");
    const v = String(body?.launch || "");
    if (!["off", "test", "live"].includes(v)) throw new HttpError(400, "Launch on X must be off, test or live.");
    await store.update("x-state.json", {}, (s) => ({ ...s, launch: v, launchBy: requireSession(req).address, launchAt: Date.now() }));
    return { ok: true, launch: v };
  });
  r.post("/api/x/poll", async ({ req }) => {
    if (!isAdmin(req)) throw new HttpError(403, "Admins only.");
    await poll();
    const st = await store.readJson("x-state.json", {});
    return { ok: true, lastPoll: st.lastPoll || null, lastError: st.lastError || null, started: !!st.sinceId };
  }, { perMin: 6 });
  if (on() && process.env.X_POLL !== "0") { setTimeout(() => poll().catch(() => {}), 60_000).unref?.(); setInterval(() => poll().catch(() => {}), POLL_MIN * 60_000).unref?.(); }
  if (streamWanted()) setTimeout(() => runStream().catch((e) => console.warn("[x] stream stopped:", e.message)), 5_000).unref?.();
}
