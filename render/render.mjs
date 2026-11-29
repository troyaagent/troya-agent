// troya-render: a real browser for Troya Check (29 Nov 2026).
//
// Many coin websites build their text in JavaScript, so a plain HTML fetch reads an empty shell ("<div id=root>") and
// Troya Check found no claims there. This small service opens a page in headless Chrome and hands back what a visitor sees:
// the rendered text, the links, the buttons, the calls the page makes (XHR / fetch, with their status) and its console errors.
//
// It runs as its own systemd service under its own user (troyarender), outside /srv/troya, so the browser can never read the
// app's keys. The unit denies private and local addresses at the kernel (IPAddressDeny), so a page cannot reach the server's
// own services or the cloud metadata address; the code checks the same again before every request.
//
// No npm packages: Chrome is driven over --remote-debugging-pipe (CDP, NUL-delimited JSON on fds 3 and 4).
//
// API (HTTP over a unix socket, RENDER_SOCKET, default /run/troya-render/render.sock):
//   POST /render {url, waitMs?}   → {ok, url, status, title, text, links:[{href,text}], buttons:[], meta:{}, calls:[{url,method,status,type}], errors:[], ms}
//   GET  /health                  → {ok, renders, queue, chrome}
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dns from "node:dns/promises";
import net from "node:net";
import { spawn } from "node:child_process";

const CHROME = process.env.CHROME_BIN || "/opt/troya-render/chrome-headless-shell-linux64/chrome-headless-shell";
const SOCKET = process.env.RENDER_SOCKET || "/run/troya-render/render.sock";
const PAGE_MS = Number(process.env.RENDER_PAGE_MS || 20000);   // one page, start to finish
const MAX_QUEUE = 6, RESTART_AFTER = 40;
const UA_TAIL = "TroyaCheck/1.0 (+https://troya.codes/check)";

/* ---------- address guard (the unit also denies these at the kernel) ---------- */
export function privateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v === "::" || v === "::1") return true;
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}
const hostOk = new Map();
async function allowedHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return false;
  if (net.isIP(h)) return !privateIp(h);
  const hit = hostOk.get(h);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  const ok = await dns.lookup(h, { all: true }).then((a) => a.length > 0 && a.every((x) => !privateIp(x.address))).catch(() => false);
  hostOk.set(h, { ok, at: Date.now() });
  if (hostOk.size > 2000) hostOk.delete(hostOk.keys().next().value);
  return ok;
}
export function allowedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) return null;
  return u;
}

/* ---------- Chrome over a pipe ---------- */
class Browser {
  constructor() { this.proc = null; this.id = 0; this.wait = new Map(); this.events = new Set(); this.buf = ""; this.renders = 0; this.dir = null; this.ua = null; this.gen = 0; }
  async start() {
    this.gen++;
    this.buf = "";
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "chs-"));
    const args = [
      "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--disable-default-apps",
      "--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions", "--mute-audio", "--hide-scrollbars",
      "--blink-settings=imagesEnabled=false", "--js-flags=--max-old-space-size=256", "--renderer-process-limit=2",
      "--window-size=1280,900", `--user-data-dir=${this.dir}`, "--remote-debugging-pipe", "about:blank",
    ];
    this.proc = spawn(CHROME, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
    this.proc.stderr.on("data", () => {}); this.proc.stderr.on("error", () => {});
    const proc = this.proc;
    proc.on("exit", (code) => { if (this.proc !== proc) return; for (const [, w] of this.wait) w.reject(new Error(`chrome exited (${code})`)); this.wait.clear(); this.proc = null; });
    this.out = this.proc.stdio[3]; this.in = this.proc.stdio[4];
    // a killed or crashed Chrome resets its pipes: that must end this browser, never the service (29 Nov 2026: ECONNRESET on
    // the pipe after a restart took the whole reader down)
    const dead = () => { if (this.proc === proc) { for (const [, w] of this.wait) w.reject(new Error("chrome pipe closed")); this.wait.clear(); this.proc = null; } };
    this.out.on("error", dead); this.in.on("error", dead); proc.on("error", dead);
    this.in.setEncoding("utf8");
    this.in.on("data", (d) => {
      if (this.proc !== proc) return;   // a browser already replaced: its late output is dropped
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\0")) >= 0) {
        const msg = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        let j; try { j = JSON.parse(msg); } catch { continue; }
        if (j.id && this.wait.has(j.id)) { const w = this.wait.get(j.id); this.wait.delete(j.id); j.error ? w.reject(new Error(j.error.message)) : w.resolve(j.result); }
        else if (j.method) for (const f of this.events) f(j);
      }
    });
    const v = await this.send("Browser.getVersion");
    this.ua = String(v.userAgent || "").replace("HeadlessChrome", "Chrome") + " " + UA_TAIL;
    this.renders = 0;
  }
  send(method, params = {}, sessionId) {
    if (!this.proc) return Promise.reject(new Error("chrome is not running"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.wait.delete(id); reject(new Error(`${method} timed out`)); }, 15000);
      this.wait.set(id, { resolve: (r) => { clearTimeout(t); resolve(r); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }
  stop() {
    const proc = this.proc, dir = this.dir;
    this.proc = null; this.gen++;
    for (const [, w] of this.wait) w.reject(new Error("chrome was restarted")); this.wait.clear();
    try { proc?.kill("SIGKILL"); } catch {}
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const B = new Browser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXTRACT = `(() => {
  const t = (s, n) => String(s || "").replace(/\\s+/g, " ").trim().slice(0, n);
  const meta = {};
  for (const m of document.querySelectorAll("meta[name], meta[property]")) { const k = (m.getAttribute("name") || m.getAttribute("property") || "").toLowerCase(); if (/^(description|og:title|og:description|og:site_name|twitter:site|twitter:creator|twitter:title|twitter:description)$/.test(k)) meta[k] = t(m.getAttribute("content"), 300); }
  const links = [...document.querySelectorAll("a[href]")].slice(0, 400).map((a) => ({ href: a.href, text: t(a.innerText || a.getAttribute("aria-label") || a.title, 80) })).filter((l) => /^https?:/i.test(l.href));
  const buttons = [...new Set([...document.querySelectorAll("button, [role=button]")].slice(0, 80).map((b) => t(b.innerText || b.getAttribute("aria-label"), 60)).filter(Boolean))];
  const body = document.body ? document.body.innerText : "";
  return { url: location.href, title: t(document.title, 200), text: body.replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 60000), links, buttons, meta };
})()`;

async function renderOnce(rawUrl, { waitMs = 2500 } = {}) {
  const u = allowedUrl(rawUrl);
  if (!u) return { ok: false, why: "only public http(s) pages can be opened" };
  if (!(await allowedHost(u.hostname))) return { ok: false, why: "that host is private or does not resolve" };
  if (!B.proc) await B.start();
  // a render that timed out keeps running in the background: its cleanup must never touch the browser the next render uses
  const gen = B.gen;
  const t0 = Date.now();
  const { browserContextId } = await B.send("Target.createBrowserContext", { disposeOnDetach: true });
  let sessionId = null;
  const calls = new Map(), errors = [];
  let mainStatus = null, mainId = null, loaded = false, inflight = 0, lastNet = Date.now();
  const onEvent = async (m) => {
    if (m.sessionId !== sessionId) return;
    const p = m.params || {};
    if (m.method === "Fetch.requestPaused") {
      const rq = p.request || {};
      const type = p.resourceType;
      let ok = /^https?:/i.test(rq.url) && !["Image", "Media", "Font"].includes(type);
      if (ok) { try { ok = await allowedHost(new URL(rq.url).hostname); } catch { ok = false; } }
      B.send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", ok ? { requestId: p.requestId } : { requestId: p.requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
    } else if (m.method === "Network.requestWillBeSent") {
      inflight++; lastNet = Date.now();
      if (p.type === "Document" && !mainId) mainId = p.requestId;
      if ((p.type === "XHR" || p.type === "Fetch" || p.type === "WebSocket" || p.type === "EventSource") && calls.size < 80) calls.set(p.requestId, { url: String(p.request?.url || "").slice(0, 300), method: p.request?.method, type: p.type, status: null });
    } else if (m.method === "Network.responseReceived") {
      if (p.requestId === mainId) mainStatus = p.response?.status ?? null;
      const c = calls.get(p.requestId); if (c) c.status = p.response?.status ?? null;
    } else if (m.method === "Network.loadingFinished" || m.method === "Network.loadingFailed") {
      inflight = Math.max(0, inflight - 1); lastNet = Date.now();
      if (m.method === "Network.loadingFailed") { const c = calls.get(p.requestId); if (c && c.status == null) c.status = p.blockedReason ? "blocked" : "failed"; }
    } else if (m.method === "Page.loadEventFired") loaded = true;
    else if (m.method === "Runtime.exceptionThrown" && errors.length < 15) errors.push(String(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "").split("\n")[0].slice(0, 200));
    else if (m.method === "Log.entryAdded" && p.entry?.level === "error" && errors.length < 15) errors.push(String(p.entry.text || "").slice(0, 200));
  };
  B.events.add(onEvent);
  try {
    const { targetId } = await B.send("Target.createTarget", { url: "about:blank", browserContextId });
    ({ sessionId } = await B.send("Target.attachToTarget", { targetId, flatten: true }));
    await Promise.all([
      B.send("Page.enable", {}, sessionId), B.send("Network.enable", {}, sessionId), B.send("Runtime.enable", {}, sessionId), B.send("Log.enable", {}, sessionId),
      B.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId),
      B.send("Network.setUserAgentOverride", { userAgent: B.ua }, sessionId),
      B.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId }).catch(() => {}),
      B.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId).catch(() => {}),
    ]);
    const nav = await B.send("Page.navigate", { url: u.href }, sessionId);
    if (nav.errorText) return { ok: false, why: `the page did not open (${nav.errorText})`, ms: Date.now() - t0 };
    const deadline = t0 + PAGE_MS - 2500;
    while (!loaded && Date.now() < deadline) await sleep(200);
    // then until the network is quiet for 800 ms (single-page apps fetch their text after load), at most waitMs more
    const quietBy = Math.min(deadline, Date.now() + Math.max(800, waitMs));
    while (Date.now() < quietBy && (inflight > 0 || Date.now() - lastNet < 800)) await sleep(150);
    // scroll once for lazy sections
    await B.send("Runtime.evaluate", { expression: "window.scrollTo(0, document.body ? document.body.scrollHeight : 0)", returnByValue: true }, sessionId).catch(() => {});
    await sleep(700);
    const r = await B.send("Runtime.evaluate", { expression: EXTRACT, returnByValue: true, timeout: 5000 }, sessionId);
    const v = r?.result?.value || {};
    // a call with no answer yet was still loading when the page was read: "pending", never a failure
    return { ok: true, status: mainStatus, ...v, calls: [...calls.values()].map((c) => (c.status == null ? { ...c, status: "pending" } : c)), errors, ms: Date.now() - t0 };
  } finally {
    B.events.delete(onEvent);
    if (B.gen === gen) {
      await B.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
      if (++B.renders >= RESTART_AFTER) B.stop();
    }
  }
}

// one page at a time (two CPUs, a small box), the rest wait in a short queue
let busy = false;
const queue = [];
function render(url, opts) {
  if (queue.length >= MAX_QUEUE) return Promise.resolve({ ok: false, why: "the reader is busy, try again shortly" });
  return new Promise((resolve) => { queue.push({ url, opts, resolve }); pump(); });
}
async function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const { url, opts, resolve } = queue.shift();
  let res;
  try {
    res = await Promise.race([renderOnce(url, opts), sleep(PAGE_MS + 4000).then(() => { B.stop(); return { ok: false, why: "the page took too long to open" }; })]);
  } catch (e) { res = { ok: false, why: String(e.message || e).slice(0, 200) }; B.stop(); }
  busy = false;
  resolve(res);
  pump();
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  // command line: node render.mjs <url>   (a quick test)
  if (process.argv[2]) {
    const r = await render(process.argv[2], {});
    console.log(JSON.stringify({ ...r, text: r.text?.slice(0, 1500), links: r.links?.slice(0, 20) }, null, 1));
    B.stop(); process.exit(0);
  }
  try { fs.unlinkSync(SOCKET); } catch {}
  const srv = http.createServer((req, res) => {
    const send = (code, j) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, renders: B.renders, queue: queue.length, busy, chrome: !!B.proc });
    if (req.method !== "POST" || req.url !== "/render") return send(404, { ok: false });
    let body = "";
    req.on("data", (d) => { body += d; if (body.length > 4096) req.destroy(); });
    req.on("end", async () => {
      let j; try { j = JSON.parse(body); } catch { return send(400, { ok: false, why: "bad json" }); }
      send(200, await render(String(j.url || ""), { waitMs: Math.min(6000, Number(j.waitMs) || 2500) }));
    });
  });
  srv.listen(SOCKET, () => { fs.chmodSync(SOCKET, 0o666); console.log(`[render] listening on ${SOCKET}`); });
  const bye = () => { B.stop(); try { fs.unlinkSync(SOCKET); } catch {} process.exit(0); };
  process.on("SIGTERM", bye); process.on("SIGINT", bye);
}
