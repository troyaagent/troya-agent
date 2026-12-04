// Troya landing v2 (draft): loader curtain call, the code inside the painting, the ask box.
(() => {
  const CA = (window.SITE && window.SITE.ca) || "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074";
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const body = document.body;

  /* ---------------- toast ---------------- */
  const toastEl = $("[data-toast]");
  let toastT;
  const toast = (msg) => { if (!toastEl) return; toastEl.textContent = msg; toastEl.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove("on"), 1800); };

  /* ---------------- anagrams of TROYA, and the CA ---------------- */
  const perms = (s) => (s.length <= 1 ? [s] : [...new Set([...s].flatMap((c, i) => perms(s.slice(0, i) + s.slice(i + 1)).map((p) => c + p)))]);
  const ANA = perms("TROYA").filter((w) => w !== "TROYA");
  const pick = (a) => a[(Math.random() * a.length) | 0];

  /* ---------------- loader ---------------- */
  const loader = $("[data-loader]");
  const pctEl = $("[data-pct]");
  const art = $("[data-art]");
  const statues = $$("[data-st] img");
  let glitchTimer = 0;

  // pixel-glitch rectangles over the statues: soft blurred blocks that jump about, like a signal settling
  const glitch = () => {
    $$("[data-st]").forEach((fig) => {
      for (let i = 0; i < 14; i++) {
        const g = document.createElement("i");
        g.className = "gl" + (i % 3 === 0 ? " px" : "");
        fig.append(g);
      }
    });
    const place = (g) => {
      const fig = g.parentElement, left = fig.classList.contains("st-l");
      const px = g.classList.contains("px");
      const w = px ? 1.6 + Math.random() * 2.6 : 3 + Math.random() * 15;
      const h = px ? w * (0.9 + Math.random() * 0.5) * 0.56 : 0.5 + Math.random() * 1.6;
      // keep them on the marble: the outer two thirds of each figure, towards the screen edge
      const x = left ? Math.random() * 62 : 38 + Math.random() * 56;
      g.style.cssText = `left:${x}%;top:${8 + Math.random() * 86}%;width:${w}%;height:${h}%;opacity:${Math.random() < 0.18 ? 0 : 1}`;
    };
    $$(".gl").forEach(place);
    glitchTimer = setInterval(() => { const all = $$(".gl"); for (let i = 0; i < 5; i++) place(pick(all)); }, 130);
  };

  const ready = (img) => new Promise((res) => {
    if (!img) return res();
    if (img.complete && img.naturalWidth) return (img.decode ? img.decode().catch(() => {}) : Promise.resolve()).then(res);
    img.addEventListener("load", () => (img.decode ? img.decode().catch(() => {}) : Promise.resolve()).then(res), { once: true });
    img.addEventListener("error", res, { once: true });
  });
  const seaReady = new Promise((res) => {
    const u = getComputedStyle($(".loader .sea")).backgroundImage.match(/url\("?(.*?)"?\)/);
    if (!u) return res();
    const im = new Image(); im.onload = im.onerror = res; im.src = u[1];
  });

  const startLoader = async () => {
    await Promise.race([Promise.all([seaReady, ...statues.map(ready)]), new Promise((r) => setTimeout(r, 2500))]);
    if (!reduce) glitch();
    const tasks = [ready(art), document.fonts ? document.fonts.ready : Promise.resolve()];
    let done = 0;
    tasks.forEach((p) => p.then(() => done++));
    const MIN = reduce ? 300 : 2100, MAX = 7000, t0 = performance.now();
    let shown = 0;
    const tick = (now) => {
      const el = now - t0;
      const real = (done / tasks.length) * 100;
      const time = Math.min(100, (el / MIN) * 100);
      let target = Math.min(real === 100 ? 100 : Math.min(92, real + 40), time);
      if (el > MAX) target = 100;
      shown += (target - shown) * 0.12 + (target > shown ? 0.25 : 0);
      if (shown > target) shown = target;
      pctEl.textContent = `${Math.round(shown)}%`;
      if (shown >= 99.6) { pctEl.textContent = "100%"; return setTimeout(reveal, 260); }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  const reveal = () => {
    loader.classList.add("out");
    body.classList.remove("is-loading");
    body.classList.add("ready");
    setTimeout(() => { clearInterval(glitchTimer); loader.classList.add("gone"); }, 2100);
  };

  /* ---------------- the code inside the painting ---------------- */
  // Under the cursor the painting turns into characters: binary, anagrams of TROYA and the contract, each tinted by the paint beneath it.
  const glyphs = (() => {
    const cv = $("[data-glyphs]");
    const ctx = cv.getContext("2d");
    const ICE = [142, 223, 245];
    let W = 0, H = 0, dpr = 1, cell = 13, cols = 0, rows = 0;
    let life = new Float32Array(0), chars = [], colr = new Uint8ClampedArray(0);
    let rowSrc = [], rowOff = [], rowT = [];
    let px = -1e4, py = -1e4, lastMove = 0, raf = 0, running = false;
    const sampler = document.createElement("canvas"), sctx = sampler.getContext("2d", { willReadFrequently: true });

    const srcFor = () => {
      const r = Math.random();
      if (r < 0.52) return { k: "bin", s: Array.from({ length: 64 }, () => (Math.random() < 0.5 ? "0" : "1")).join("") };
      if (r < 0.8) return { k: "ana", s: Array.from({ length: 10 }, () => (Math.random() < 0.22 ? "TROYA" : pick(ANA))).join(" ") + " " };
      return { k: "ca", s: CA + "  " };
    };
    const charAt = (r, c) => { const src = rowSrc[r]; return src.s[(c + rowOff[r]) % src.s.length]; };

    const sample = () => {
      if (!art || !art.naturalWidth) return;
      sampler.width = cols; sampler.height = rows;
      // the painting's real box on screen (its zoom transform and the phone offset included), then object-fit: cover inside it
      const iw = art.naturalWidth, ih = art.naturalHeight, b = art.getBoundingClientRect();
      const [ox, oy] = getComputedStyle(art).objectPosition.split(" ").map((v) => parseFloat(v) / 100);
      const s = Math.max(b.width / iw, b.height / ih), dw = iw * s, dh = ih * s;
      const dx = b.left + (b.width - dw) * (isNaN(ox) ? 0.5 : ox), dy = b.top + (b.height - dh) * (isNaN(oy) ? 0.5 : oy);
      sctx.clearRect(0, 0, cols, rows);
      sctx.drawImage(art, dx / cell, dy / cell, dw / cell, dh / cell);
      try { colr = sctx.getImageData(0, 0, cols, rows).data; } catch { colr = new Uint8ClampedArray(cols * rows * 4).fill(200); }
    };
    const size = () => {
      dpr = Math.min(2, devicePixelRatio || 1);
      W = innerWidth; H = innerHeight;
      cell = W < 760 ? 16 : 20;
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + "px"; cv.style.height = H + "px";
      cols = Math.ceil(W / cell); rows = Math.ceil(H / cell);
      life = new Float32Array(cols * rows);
      rowSrc = Array.from({ length: rows }, srcFor); rowOff = Array.from({ length: rows }, () => (Math.random() * 64) | 0); rowT = new Float32Array(rows);
      sample();
    };
    const touch = (x, y, R, amt = 1) => {
      const c0 = Math.max(0, ((x - R) / cell) | 0), c1 = Math.min(cols - 1, ((x + R) / cell) | 0);
      const r0 = Math.max(0, ((y - R) / cell) | 0), r1 = Math.min(rows - 1, ((y + R) / cell) | 0);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const dx = c * cell + cell / 2 - x, dy = r * cell + cell / 2 - y;
        const d = Math.sqrt(dx * dx + dy * dy) / R;
        if (d > 1) continue;
        const v = (1 - d * d) * amt;
        const i = r * cols + c;
        if (v > life[i]) life[i] = v;
      }
      wake();
    };
    const draw = (now) => {
      raf = 0;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.font = `${W < 760 ? 10 : 12}px "JetBrains Mono", ui-monospace, monospace`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      let any = false;
      for (let r = 0; r < rows; r++) {
        let rowLive = false;
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c, l = life[i];
          if (l < 0.02) { life[i] = 0; continue; }
          any = true; rowLive = true;
          const x = c * cell, y = r * cell, k = i * 4;
          // light digits straight on the paint, as on ORBIO: cream with a breath of the colour beneath and Troya ice
          const m = 0.18, w = 0.62;
          const R = Math.min(255, colr[k] * (1 - w - m) + 255 * w + ICE[0] * m) | 0;
          const G = Math.min(255, colr[k + 1] * (1 - w - m) + 250 * w + ICE[1] * m) | 0;
          const B = Math.min(255, colr[k + 2] * (1 - w - m) + 242 * w + ICE[2] * m) | 0;
          ctx.fillStyle = `rgba(${R},${G},${B},${Math.min(0.9, l * 0.95)})`;
          ctx.fillText(charAt(r, c), x + cell / 2, y + cell / 2 + 0.5);
          life[i] = l * 0.9 - 0.012;
        }
        // a quiet row picks new words (binary, a TROYA anagram or the CA) for the next pass of the cursor
        if (!rowLive && now - rowT[r] > 1500) { rowT[r] = now; rowSrc[r] = srcFor(); rowOff[r] = (Math.random() * 64) | 0; }
      }
      if (any || running) raf = requestAnimationFrame(draw);
    };
    const wake = () => { if (!raf) raf = requestAnimationFrame(draw); };

    const onMove = (e) => {
      px = e.clientX; py = e.clientY; lastMove = performance.now();
      touch(px, py, W < 760 ? 80 : 130);
    };
    // when nobody moves the cursor, the horse murmurs a little code now and then, so people know to try it
    const idle = () => {
      if (document.hidden || performance.now() - lastMove < 2600 || body.classList.contains("is-loading")) return;
      const hx = W < 760 ? 0.5 : 0.72, hy = W < 760 ? 0.66 : 0.42;
      touch(W * (hx + (Math.random() - 0.5) * 0.14), H * (hy + (Math.random() - 0.5) * 0.24), 30 + Math.random() * 34, 0.75);
    };
    const fields = [{ x: 0.86, y: 0.36, r: 120 }, { x: 0.12, y: 0.62, r: 140 }, { x: 0.8, y: 0.7, r: 110 }];
    const ambient = () => {
      if (document.hidden || body.classList.contains("is-loading")) return;
      const t = performance.now() / 1000;
      fields.forEach((f, n) => {
        const x = W * (f.x + Math.sin(t * 0.13 + n * 2) * 0.03), y = H * (f.y + Math.cos(t * 0.11 + n) * 0.04);
        touch(x + (Math.random() - 0.5) * f.r, y + (Math.random() - 0.5) * f.r, f.r * (0.35 + Math.random() * 0.3), 0.32);
      });
    };
    const burst = () => {
      if (reduce) return;
      let n = 0;
      const t = setInterval(() => { idle.call(null); touch(W * (W < 760 ? 0.3 + Math.random() * 0.4 : 0.62 + Math.random() * 0.22), H * (W < 760 ? 0.55 + Math.random() * 0.25 : 0.25 + Math.random() * 0.45), 40 + Math.random() * 50, 0.9); if (++n > 10) clearInterval(t); }, 70);
    };

    size();
    addEventListener("resize", () => { clearTimeout(size.t); size.t = setTimeout(size, 120); }, { passive: true });
    art && art.addEventListener("load", sample);
    art && art.addEventListener("transitionend", sample);
    addEventListener("pointermove", onMove, { passive: true });
    addEventListener("pointerdown", onMove, { passive: true });
    /* owner, 4 Dec: only under the cursor, transparent letters, gone as soon as the cursor moves on */
    return { burst };
  })();

  /* ---------------- scramble: TROYA through its anagrams, the CA through hex ---------------- */
  const HEX = "0123456789abcdefABCDEF";
  const scramble = (el, final, kind) => {
    if (el._scr) return;
    const len = final.length, start = performance.now(), dur = kind === "troya" ? 900 : 1100;
    const step = (now) => {
      const p = Math.min(1, (now - start) / dur);
      let out = "";
      if (kind === "troya") {
        out = p < 1 ? pick(ANA) : final;
      } else {
        const fixed = Math.floor(p * len);
        for (let i = 0; i < len; i++) out += i < fixed || i < 2 ? final[i] : pick([...HEX]);
      }
      el.textContent = out;
      if (p < 1) el._scr = requestAnimationFrame(step); else { el._scr = 0; el.textContent = final; }
    };
    el._scr = requestAnimationFrame(step);
  };
  $$("[data-scramble]").forEach((el) => {
    const host = el.closest("a, button") || el;
    host.addEventListener("pointerenter", () => scramble(el, el.dataset.final || (el.dataset.final = el.textContent), el.dataset.scramble));
  });

  /* ---------------- ask: a contract goes to Troya Check, words go to the agent ---------------- */
  const form = $("[data-ask]"), input = $("[data-ask-in]"), verb = $("[data-ask-verb]");
  const isAddr = (v) => /^0x[0-9a-fA-F]{40}$/.test(v.trim());
  // words shown by script go through the page's translator (English stays as is)
  const t = (x) => (window.TroyaI18n && window.TroyaI18n.t ? window.TroyaI18n.t(x) : x);
  input?.addEventListener("input", () => { verb.textContent = t(isAddr(input.value) ? "Check" : "Ask"); });
  input?.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v) { input.focus(); return; }
    location.href = isAddr(v) ? `/check/${v}` : `/agent#/agent?q=${encodeURIComponent(v)}`;
  });
  // the placeholder types a few real things people ask
  if (input && !reduce) {
    const ideas = ["Ask anything, or paste a coin contract", "is 0x… safe to buy?", "swap 0.01 ETH to $TROYA", "what moved on Robinhood Chain today?", "launch a coin with buyback & burn"];
    let i = 0, j = 0, back = false, hold = 0;
    setInterval(() => {
      if (document.activeElement === input || input.value) return;
      const w = t(ideas[i]);
      if (hold > 0) { hold--; return; }
      if (!back) { j++; if (j >= w.length) { back = true; hold = 22; } }
      else { j -= 2; if (j <= 0) { j = 0; back = false; i = (i + 1) % ideas.length; } }
      input.placeholder = w.slice(0, j);
    }, 55);
  }

  startLoader();
})();
