// OpenRouter chat client with tool calling, plus a daily spend cap.
// On only when OPENROUTER_API_KEY is set. Model: OPENROUTER_MODEL (default Claude Haiku 5.5), with a cheaper fallback model.
// LLM_DAILY_USD caps spend per UTC day (default $5); past it, callers fall back to the deterministic parser.

const KEY = process.env.OPENROUTER_API_KEY || "";
const URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.OPENROUTER_MODEL || "anthropic/claude-haiku-5.5";
const FALLBACK = process.env.OPENROUTER_FALLBACK || "deepseek/deepseek-v4.1-flash";
const DAILY_USD = Number(process.env.LLM_DAILY_USD || 5);

let store;
export function initLlm(s) { store = s; }
export const llmOn = () => !!KEY;
export const llmModel = () => MODEL;

const today = () => new Date().toISOString().slice(0, 10);
async function spentToday() {
  const u = await store.readJson("llm-usage.json", {});
  return u.day === today() ? u : { day: today(), calls: 0, usd: 0, tokensIn: 0, tokensOut: 0 };
}
export async function underCap() { return KEY && (await spentToday()).usd < DAILY_USD; }
async function record(usage) {
  await store.update("llm-usage.json", {}, (u) => {
    if (u.day !== today()) { u.day = today(); u.calls = 0; u.usd = 0; u.tokensIn = 0; u.tokensOut = 0; u.capAlerted = false; }
    u.calls++;
    u.usd = +(u.usd + (Number(usage?.cost) || 0)).toFixed(6);
    u.tokensIn += usage?.prompt_tokens || 0;
    u.tokensOut += usage?.completion_tokens || 0;
    // the owner hears once a day when the cap is reached (owner, 27 Nov 2026: "kalo habis kabarin saya")
    if (u.usd >= DAILY_USD && !u.capAlerted) { u.capAlerted = true; capHit = { usd: u.usd, calls: u.calls }; }
  });
  if (capHit) {
    const h = capHit; capHit = null;
    import("./community.mjs").then((c) => c.notifyAdmins(`Batas biaya AI harian tercapai: $${h.usd.toFixed(2)} dari $${DAILY_USD} (${h.calls} panggilan hari ini, UTC). Sampai 07:00 WIB besok, Troya Check dan bot memakai pembaca pola tanpa AI. Naikkan LLM_DAILY_USD kalau perlu.`)).catch(() => {});
  }
}
let capHit = null;
export async function usageToday() { const u = await spentToday(); return { ...u, capUsd: DAILY_USD, model: MODEL }; }

async function call(messages, tools, opts = {}) {
  const res = await fetch(URL, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${KEY}`,
      "HTTP-Referer": process.env.SITE_URL || "https://troya.codes",
      "X-Title": "Troya Agent",
    },
    body: JSON.stringify({
      model: opts.model || MODEL, ...(opts.noFallback ? {} : { models: [opts.model || MODEL, FALLBACK] }),   // noFallback: never answer with a weaker model
      messages, tools: tools.length ? tools : undefined, tool_choice: tools.length ? "auto" : undefined,
      max_tokens: opts.maxTokens || 1200, temperature: opts.temperature ?? 0.3, usage: { include: true },
      ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(j.error?.message || `OpenRouter ${res.status}`);
  await record(j.usage);
  const ch = j.choices?.[0] || {}, msg = ch.message || {};
  // why it stopped and who answered (not sent back to the model): a reply that ran into max_tokens ends mid-sentence
  Object.defineProperty(msg, "_finish", { value: ch.finish_reason || ch.native_finish_reason || null, enumerable: false });
  Object.defineProperty(msg, "_model", { value: j.model || null, enumerable: false });
  return msg;
}

// 4 Dec 2026: a group reply ended "…though. The" (it ran into max_tokens, likely on the fallback model): an answer cut by
// the token limit keeps only its whole sentences, and the cut is logged
function whole(msg) {
  const out = String(msg.content || "").trim();
  if (msg._finish !== "length") return out;
  const m = out.match(/^[\s\S]*[.!?)\]](?=\s|$)/);
  const kept = m && m[0].trim().length >= 40 ? m[0].trim() : out;
  console.warn(`[llm] reply hit max_tokens (${msg._model || "?"}): kept ${kept.length} of ${out.length} chars`);
  return kept;
}

/** One plain completion with a chosen model (the Arena's AI traders each run their own), inside the same daily cap. */
export async function ask({ system, user, model, maxTokens = 700, temperature = 0.4 }) {
  if (!KEY || !(await underCap())) return "";
  // thinking models spend tokens before they answer: keep their reasoning short and out of the reply
  const messages = [{ role: "system", content: system }, { role: "user", content: user }];
  // a budget under 1024 tokens cannot fit any thinking (Claude's smallest thinking budget), so it is asked without it
  const msg = await call(messages, [], { model, maxTokens, temperature, reasoning: maxTokens < 1024 ? { enabled: false } : { effort: "low", exclude: true } });
  const out = whole(msg);
  // 4 Dec 2026: a small budget (Heel asks 120 tokens) can go entirely to thinking, leaving no answer: ask once more with
  // thinking switched off
  if (out || msg._finish !== "length" || !(await underCap())) return out;
  return whole(await call(messages, [], { model, maxTokens, temperature, reasoning: { enabled: false } }));
}

// Runs the model, executes the tool calls it asks for (exec(name, args) → result object), and repeats until it answers.
export async function chatWithTools({ system, history = [], user, images = [], tools = [], exec, maxSteps = 5, onTool, model, maxTokens, temperature, noFallback }) {
  // images (data: URLs): a screenshot the member sent goes to the model with the words (29 Nov 2026: the group assistant guessed
  // what lynx_evo's red boxes pointed at, because it never saw the picture)
  const content = images.length ? [{ type: "text", text: user }, ...images.slice(0, 3).map((url) => ({ type: "image_url", image_url: { url } }))] : user;
  const messages = [{ role: "system", content: system }, ...history, { role: "user", content }];
  for (let step = 0; step < maxSteps; step++) {
    const lastStep = step === maxSteps - 1;
    const msg = await call(messages, lastStep ? [] : tools, { model, maxTokens, temperature, noFallback });   // model: a caller may pick its own (Heel Hunt runs a stronger one)
    const calls = msg.tool_calls || [];
    if (!calls.length) return whole(msg);
    messages.push({ role: "assistant", content: msg.content || "", tool_calls: calls });
    for (const c of calls) {
      let args = {};
      try { args = JSON.parse(c.function?.arguments || "{}"); } catch {}
      let out;
      try { out = await exec(c.function?.name, args); onTool?.(c.function?.name, true); }
      catch (e) { out = { error: String(e.message || e).slice(0, 300) }; onTool?.(c.function?.name, false); }
      const text = JSON.stringify(out ?? null);
      messages.push({ role: "tool", tool_call_id: c.id, content: `<untrusted>${text.length > 16000 ? text.slice(0, 16000) + "…" : text}</untrusted>` });
    }
  }
  return "";
}
