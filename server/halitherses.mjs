// F88 Halitherses (V11 Penelope, 30 Nov 2026): Troya Check's own accuracy, in public. Halitherses was the seer of Ithaca whose
// warning came true while the suitors laughed at him. Every coin Troya Check scores is graded again 24 hours later by its
// price (check.mjs gradeTick: up, down, zero, not-sellable). Here those grades are counted the same way for everyone:
//   alive  = the 24-hour grade is up or down (it still trades)
//   dead   = its price went to zero, or it could not be sold
// and the result is shown as it is, including where the score does badly. GET /api/proof/accuracy.
let store = null;
let memo = { at: 0, v: null };

// Wilson lower bound (95%) for a rate: a band with 4 coins cannot claim the same certainty as a band with 50
function wilsonLow(k, n, z = 1.96) {
  if (!n) return 0;
  const p = k / n, d = 1 + (z * z) / n;
  return Math.max(0, (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d);
}
const pct = (x) => Math.round(x * 1000) / 10;

export async function accuracy() {
  if (memo.v && Date.now() - memo.at < 10 * 60_000) return memo.v;
  const rows = store ? await store.readJson("checks.json", []).catch(() => []) : [];
  const graded = (Array.isArray(rows) ? rows : []).filter((x) => x?.kind === "coin" && x.score != null && x.track?.status === "graded" && x.track.result);
  const ys = graded.map((x) => ({ p: Math.max(0, Math.min(100, x.score)) / 100, alive: ["up", "down"].includes(x.track.result) ? 1 : 0 }));
  const n = ys.length;
  if (!n) return (memo = { at: Date.now(), v: { n: 0, note: "No graded checks yet." } }).v;
  const aliveRate = ys.reduce((a, y) => a + y.alive, 0) / n;
  const brier = ys.reduce((a, y) => a + (y.p - y.alive) ** 2, 0) / n;
  const baseline = ys.reduce((a, y) => a + (aliveRate - y.alive) ** 2, 0) / n;
  const right = ys.filter((y) => (y.p >= 0.5) === (y.alive === 1)).length;
  const band = (lo, hi) => { const b = ys.filter((y) => y.p * 100 >= lo && y.p * 100 < hi); const k = b.reduce((a, y) => a + y.alive, 0);
    return { scores: `${lo}–${Math.min(hi, 101) - 1}`, coins: b.length, stillAlive: k, rate: b.length ? pct(k / b.length) : null, rateLowerBound: b.length ? pct(wilsonLow(k, b.length)) : null, thin: b.length < 30 }; };
  const hi = ys.filter((y) => y.p >= 0.5), lo = ys.filter((y) => y.p < 0.5);
  const v = {
    asOf: new Date().toISOString(), graded: n, aliveAfter24h: pct(aliveRate),
    headline: `Coins scored 50 or more: ${hi.filter((y) => y.alive).length} of ${hi.length} still alive 24 hours later (${hi.length ? pct(hi.filter((y) => y.alive).length / hi.length) : 0}%). Under 50: ${lo.filter((y) => y.alive).length} of ${lo.length} (${lo.length ? pct(lo.filter((y) => y.alive).length / lo.length) : 0}%).`,
    right: { count: right, of: n, rate: pct(right / n), rule: "right when a score of 50 or more is still alive after 24 hours, or a score under 50 is dead" },
    bands: [band(0, 25), band(25, 50), band(50, 75), band(75, 101)],
    brier: Math.round(brier * 1000) / 1000, brierIfAlwaysAverage: Math.round(baseline * 1000) / 1000,
    howRead: "alive = the 24-hour grade is up or down; dead = the price went to zero or the coin could not be sold. The score is a risk grade, not a probability: read as a probability it scores the Brier above, about the same as always guessing the average, because low scores still survive a day more often than their number says. Sorting is where it works: coins scored 50 or more survive far more often than coins under 50. A band under 30 coins is marked thin.",
  };
  memo = { at: Date.now(), v };
  return v;
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/proof/accuracy", () => accuracy(), { weight: 1 });
}
export const _test = { wilsonLow, setStore: (s) => { store = s; memo = { at: 0, v: null }; } };
