// What a Telegram member sends besides words, made readable for the group assistant (29 Nov 2026).
//
// The owner: "the bot must be smart, not only screenshots: videos and documents too, it must see anything". The assistant had
// guessed what lynx_evo's red boxes meant because it never saw the picture, and Xivor's formatted report never reached it.
//
//   photo, sticker, GIF thumbnail          → an image for the model
//   video, video note, GIF, video file     → up to 4 frames spread over the clip (ffmpeg), else its thumbnail
//   PDF                                    → the text of its first 6 pages (pdftotext)
//   Word (.docx)                           → its text (word/document.xml)
//   text, Markdown, CSV, JSON, code, HTML  → the text itself
//   image sent as a file                   → an image
//   poll, location, contact, voice, audio  → a line that says what it is
//
// Everything a member sends is untrusted. Files are read at most 20 MB (Telegram's own limit for bots), every tool has a
// timeout, and ffmpeg reads the clip from stdin with only the pipe protocol allowed, so a crafted playlist cannot make it open
// a file on the server.
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_BYTES = 20_000_000, MAX_TEXT = 8000;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|js|mjs|ts|py|sol|rs|go|log|ini|toml|env\.example)$/i;

async function download(fileId, tg) {
  const f = await tg("getFile", { file_id: fileId }).catch(() => null);
  const p = f?.file_path || f?.result?.file_path;
  if (!p || !process.env.TELEGRAM_BOT_TOKEN) return null;
  const r = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${p}`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!r?.ok) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length <= MAX_BYTES ? buf : null;
}
function run(cmd, args, { input = null, timeoutMs = 30_000, maxOut = 30_000_000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] });
    const out = []; let size = 0, done = false;
    const end = (code) => { if (done) return; done = true; clearTimeout(t); resolve({ code, out: Buffer.concat(out) }); };
    const t = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} end(-1); }, timeoutMs);
    p.stdout.on("data", (d) => { size += d.length; if (size <= maxOut) out.push(d); else { try { p.kill("SIGKILL"); } catch {} } });
    p.on("error", () => end(-1));
    p.on("close", (code) => end(code));
    p.stdin.on("error", () => {});
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}
const dataUrl = (buf, mime = "image/jpeg") => `data:${mime};base64,${buf.toString("base64")}`;

/** up to n JPEG frames spread over a clip, read from stdin only */
export async function videoFrames(buf, durationS = 0, n = 4) {
  const every = Math.max(0.5, (Number(durationS) || 8) / (n + 1));
  const r = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0",
    "-vf", `fps=1/${every.toFixed(2)},scale=768:-2`, "-frames:v", String(n), "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "5", "pipe:1"], { input: buf, timeoutMs: 40_000 });
  if (!r.out.length) return [];
  // split the MJPEG stream on JPEG start/end markers
  const frames = [];
  for (let i = 0; i < r.out.length - 1 && frames.length < n; i++) {
    if (r.out[i] !== 0xff || r.out[i + 1] !== 0xd8) continue;
    let j = i + 2;
    while (j < r.out.length - 1 && !(r.out[j] === 0xff && r.out[j + 1] === 0xd9)) j++;
    if (j >= r.out.length - 1) break;
    frames.push(r.out.subarray(i, j + 2)); i = j + 1;
  }
  return frames.map((f) => dataUrl(f));
}
async function withTemp(buf, ext, fn) {
  const dir = await mkdtemp(join(tmpdir(), "tgm-"));
  const file = join(dir, `f${ext}`);
  try { await writeFile(file, buf, { mode: 0o600 }); return await fn(file); } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
export async function pdfText(buf) {
  return withTemp(buf, ".pdf", async (f) => { const r = await run("pdftotext", ["-l", "6", "-layout", "-enc", "UTF-8", f, "-"], { timeoutMs: 25_000, maxOut: 2_000_000 }); return clip(r.out.toString("utf8")); });
}
export async function docxText(buf) {
  return withTemp(buf, ".docx", async (f) => {
    const r = await run("unzip", ["-p", f, "word/document.xml"], { timeoutMs: 15_000, maxOut: 5_000_000 });
    return clip(r.out.toString("utf8").replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'));
  });
}
const clip = (t) => { const v = String(t || "").replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(); return v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT)}\n[the rest of the file was trimmed by Troya]` : v; };

/** → { images: [data: URL], notes: [line] } for one message (its own attachments only) */
/* the member's latest picture, clip or file in this chat (30 Nov 2026). Roq sent a screenshot of a sign-in error, then
 * "Still not working I'm on Coinbase" without replying to it; the assistant saw no picture with that message and took back
 * its correct reading of the screenshot ("I can't actually see your screenshot"). lynx_evo's "look at the arrow" went the
 * same way. A message with nothing attached and no reply now brings the same member's last media from the 15 minutes before. */
const recent = new Map();            // `${chat}:${user}` → { at, m }
const RECENT_MS = 15 * 60_000;
export const hasMedia = (m) => !!(m && (m.photo || m.video || m.video_note || m.animation || m.document));
export function remember(m) {
  if (!hasMedia(m) || !m.chat?.id || !m.from?.id) return;
  recent.set(`${m.chat.id}:${m.from.id}`, { at: Date.now(), m });
  if (recent.size > 2000) for (const [k, v] of recent) if (Date.now() - v.at > RECENT_MS) recent.delete(k);
}
export function recentOf(m) {
  const v = m?.chat?.id && m.from?.id ? recent.get(`${m.chat.id}:${m.from.id}`) : null;
  if (!v || Date.now() - v.at > RECENT_MS || v.m.message_id === m.message_id || v.m.message_id === m.reply_to_message?.message_id) return null;
  return { m: v.m, minutes: Math.max(1, Math.round((Date.now() - v.at) / 60_000)) };
}
export async function mediaFor(m, tg) {
  const images = [], notes = [];
  if (!m) return { images, notes };
  const big = (sizes) => (Array.isArray(sizes) && sizes.length ? sizes[sizes.length - 1] : null);
  if (m.photo) { const b = await download(big(m.photo)?.file_id, tg); if (b) images.push(dataUrl(b)); }
  const clipOf = m.video || m.video_note || m.animation || (m.document && /^video\//.test(m.document.mime_type || "") ? m.document : null);
  if (clipOf) {
    const kind = m.video ? "a video" : m.video_note ? "a round video message" : m.animation ? "a GIF" : "a video file";
    const b = clipOf.file_size && clipOf.file_size > MAX_BYTES ? null : await download(clipOf.file_id, tg);
    let frames = b ? await videoFrames(b, clipOf.duration).catch(() => []) : [];
    if (!frames.length && (clipOf.thumbnail || clipOf.thumb)) { const t = await download((clipOf.thumbnail || clipOf.thumb).file_id, tg); if (t) frames = [dataUrl(t)]; }
    images.push(...frames);
    notes.push(`${kind}${clipOf.duration ? ` of ${clipOf.duration} s` : ""}${frames.length ? `: ${frames.length} frame${frames.length === 1 ? "" : "s"} from it are attached in order` : ": it could not be opened"}`);
  }
  if (m.sticker) {
    const s = m.sticker, src = s.is_animated || s.is_video ? (s.thumbnail || s.thumb) : s;
    const b = src?.file_id ? await download(src.file_id, tg) : null;
    if (b) images.push(dataUrl(b, s.is_animated || s.is_video ? "image/jpeg" : "image/webp"));
    notes.push(`a sticker${s.emoji ? ` (${s.emoji})` : ""}`);
  }
  const d = m.document;
  if (d && !clipOf) {
    const name = String(d.file_name || "file"), mime = String(d.mime_type || "");
    const b = d.file_size && d.file_size > MAX_BYTES ? null : await download(d.file_id, tg);
    if (!b) notes.push(`a file "${name}" that could not be opened (over 20 MB or not readable)`);
    else if (/^image\//.test(mime)) { images.push(dataUrl(b, /png|webp|gif/.test(mime) ? mime : "image/jpeg")); notes.push(`an image file "${name}"`); }
    else if (/pdf/.test(mime) || /\.pdf$/i.test(name)) { const t = await pdfText(b).catch(() => ""); notes.push(t ? `a PDF "${name}", its text (first pages):\n${t}` : `a PDF "${name}" with no readable text (it may be scanned images)`); }
    else if (/wordprocessingml|msword/.test(mime) || /\.docx$/i.test(name)) { const t = await docxText(b).catch(() => ""); notes.push(t ? `a Word document "${name}", its text:\n${t}` : `a Word document "${name}" that could not be read`); }
    else if (/^text\/|json|csv|xml|javascript/.test(mime) || TEXT_EXT.test(name)) notes.push(`a text file "${name}":\n${clip(b.toString("utf8"))}`);
    else notes.push(`a file "${name}" (${mime || "unknown type"}) that Troya cannot read`);
  }
  if (m.poll) notes.push(`a poll: "${m.poll.question}" with the options ${(m.poll.options || []).map((o) => `"${o.text}"`).join(", ")}`);
  if (m.location) notes.push("a location pin");
  if (m.contact) notes.push("a contact card");
  if (m.voice || m.audio) notes.push(m.voice ? `a voice message of ${m.voice.duration || "?"} s (Troya cannot listen to audio yet: ask them to type it)` : `an audio file "${m.audio.title || m.audio.file_name || "audio"}" (Troya cannot listen to audio yet)`);
  return { images: images.slice(0, 4), notes };
}
