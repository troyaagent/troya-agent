// F89 The Twelve Axes (V11 Penelope, 30 Nov 2026; idea from studying agent projects that publish their own rule checks).
// Odysseus proved who he was by sending one arrow through twelve axe heads. Troya proves its rules the same way: twelve rules
// the money and the scores run on are checked against the live code every time the server starts, offline and in under a
// second, and the result is public at GET /api/proof/axes (and on /proof). A rule that fails is shown as failed, never hidden.
//
// Every check calls the same functions production uses. Nothing here reads the network, signs or posts.
const results = { checkedAt: null, held: 0, total: 0, ms: 0, axes: [] };

const ok = (cond, why) => { if (!cond) throw new Error(why); };

async function axesList() {
  const S = await import("./story.mjs");
  const C = await import("./check.mjs");
  const P = await import("./phoenix.mjs").catch(() => null);
  const facts = (over = {}) => ({ mentionsThis: false, otherTokens: [], mutual: null, repos: [], ...over });
  const cl = { page: { url: "https://coin.example/" } };
  const j = (over = {}) => ({ core: "An app", word: "MOSTLY REAL", score: 70, headline: "It works.", checked: [{ status: "pass", text: "Seen", url: "https://coin.example/app" }], borrowedName: false, seenWorking: "yes", ...over });
  const A = "0x42a5de866eea44fc007044b5f17f098487f423db";
  const coin = (over = {}) => ({ kind: "coin", address: A, symbol: "TEST", score: 60, label: "Some flags", tone: "warn", headline: "A coin.", reasons: [], findings: [], coin: { launchpad: "pons" },
    story: { status: "scored", word: "PARTLY REAL", score: 50, headline: "It half works.", checked: [{ status: "pass", text: "The website names this exact contract." }] }, ...over });
  const prev = { score: 36, story: { word: "PARTLY REAL", score: 44 }, at: Date.now() - 2 * 864e5, reasons: [{ tone: "bad", text: "Wallets linked to the dev have sold 97% of what they got." }] };
  return [
    ["A website that names another contract with the same ticker makes the Story FAKE, 12 at most", () => {
      const s = S._test.storyFrom(j({ word: "REAL", score: 90 }), facts({ otherTokens: [{ address: "0x1111111111111111111111111111111111111111", symbol: "TEST", name: "Test" }] }), cl);
      ok(s.word === "FAKE" && s.score <= 12, `got ${s.word} ${s.score}`);
    }],
    ["A SCAM reading stays at 12 or below whatever score the judge wrote", () => {
      const s = S._test.storyFrom(j({ word: "SCAM", score: 60 }), facts(), cl);
      ok(s.score <= 12, `got ${s.score}`);
    }],
    ["A product nobody could see working is held to PARTLY REAL, 48 at most", () => {
      const s = S._test.storyFrom(j({ word: "MOSTLY REAL", score: 70, seenWorking: "no" }), facts(), cl);
      ok(s.score <= 48, `got ${s.word} ${s.score}`);
    }],
    ["The CA line never says \"same CA\" for a copy, it says careful", () => {
      const line = C.caLine(coin({ story: { status: "scored", word: "FAKE", score: 10, checked: [{ status: "fail", text: "The website names a different TEST contract (0x1111…1111), not this one." }] } }));
      ok(/careful/.test(line) && !/same CA/.test(line), line);
    }],
    ["An X reply puts the real CA inside its first 280 characters", () => {
      const t = C.xRichText(coin(), [], { xShows: true });
      const i = t.indexOf("0x42A5DE866EEA44FC007044b5F17F098487F423Db");
      ok(i >= 0 && i < 250, `CA at ${i}`);
    }],
    ["An X reply carries one cashtag at most (X refuses more)", () => {
      const t = C.xRichText(coin({ headline: "$TEST and $ETH and $USDG", reasons: [{ tone: "bad", short: "$TEST dumped" }] }));
      ok((t.match(/\$[A-Za-z]/g) || []).length <= 1, t.slice(0, 120));
    }],
    ["TOTAL is the rounded mean of the coin and the Story, and there is no TOTAL without a Story", () => {
      ok(C.totalOf(coin({ score: 61 })) === 56, `got ${C.totalOf(coin({ score: 61 }))}`);
      ok(C.totalOf(coin({ story: null })) === null, "a total without a story");
    }],
    ["A one-point drift is never reported as a re-check change", () => {
      ok(C.changeBlock(coin({ score: 37, story: { status: "scored", word: "PARTLY REAL", score: 44 } }), prev) === null, "drift reported");
    }],
    ["A red flag that only changed its label is neither gone nor new", () => {
      const b = C.changeBlock(coin({ score: 70, story: { status: "scored", word: "MOSTLY REAL", score: 72 }, reasons: [{ tone: "risky", short: "1 red flag: Wallets linked to the dev have sold 97% of what they got." }] }), prev) || "";
      ok(!/Gone:.*97%|New:.*97%/.test(b), b);
    }],
    ["\"check your dms\" is not taken as a request for a check (no replies nobody asked for)", () => {
      ok(C.parseCheckRequest("@Troyaagent check your dms", "https://troya.codes/check/" + A) === null, "taken as a check");
    }],
    ["A plain \"check\" never forces a fresh, paid read; \"check again\" does", () => {
      ok(!C.wantsFresh("@Troyaagent check $TEST") && C.wantsFresh("@Troyaagent check again"), "fresh-read rule broken");
    }],
    ["A record's lower bound never claims more than its plain success rate", () => {
      ok(P?._test?.wilsonLow, "wilsonLow not exported");
      for (const [w, n] of [[0, 1], [1, 1], [3, 10], [9, 10], [50, 100]]) { const lo = P._test.wilsonLow(w, n); ok(lo >= 0 && lo <= w / n + 1e-9, `w=${w} n=${n} lo=${lo}`); }
    }],
  ];
}

export async function runAxes() {
  const t0 = Date.now(), out = [];
  let list = [];
  try { list = await axesList(); } catch (e) { out.push({ rule: "load the rules", ok: false, why: String(e.message).slice(0, 200) }); }
  for (const [rule, fn] of list) {
    try { await fn(); out.push({ rule, ok: true }); }
    catch (e) { out.push({ rule, ok: false, why: String(e.message).slice(0, 200) }); }
  }
  Object.assign(results, { checkedAt: new Date().toISOString(), held: out.filter((x) => x.ok).length, total: out.length, ms: Date.now() - t0, axes: out });
  if (results.held < results.total) console.warn(`[axes] ${results.total - results.held} of ${results.total} rules failed at boot`);
  return results;
}

export async function register(r) {
  setTimeout(() => runAxes().catch((e) => console.warn("[axes]", e.message)), 4000).unref?.();
  r.get("/api/proof/axes", () => ({ ...results, note: "Twelve rules the money and the scores run on, checked against the live code every time the server starts. Offline: nothing is read, signed or posted." }), { weight: 1 });
}
