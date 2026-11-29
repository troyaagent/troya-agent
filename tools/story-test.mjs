// Story score rules (server/story.mjs): the bands, and the rules written in code over the AI judge's answer.
//   node tools/story-test.mjs        offline, fixtures only; nothing read, nothing posted
import assert from "node:assert/strict";
const S = await import("../server/story.mjs");
let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("ok  ", name); } catch (e) { fail++; console.log("FAIL", name, "\n     ", e.message); } };
const facts = (over = {}) => ({ mentionsThis: false, otherTokens: [], mutual: null, repos: [], ...over });
const cl = { page: { url: "https://coin.example/" } };
const j = (over = {}) => ({ core: "An AI agent that trades", word: "MOSTLY REAL", score: 70, headline: "It works.", checked: [{ status: "pass", text: "Seen", url: "https://coin.example/app" }], borrowedName: false, seenWorking: "yes", ...over });

await t("the seven words have bands from 0 to 100, in order from best to worst", () => {
  assert.deepEqual(S.WORDS.map((w) => w.word), ["REAL", "MOSTLY REAL", "PARTLY REAL", "UNPROVEN", "HOLLOW", "FAKE", "SCAM"]);
  assert.equal(S.WORDS[0].max, 100); assert.equal(S.WORDS.at(-1).min, 0);
});
await t("a score outside its word's band is pulled into the band", () => {
  assert.equal(S.storyFrom(j({ word: "REAL", score: 40 }), facts(), cl).score, 80);
  assert.equal(S.storyFrom(j({ word: "SCAM", score: 60 }), facts(), cl).score, 12);
});
await t("the site naming this exact contract is a pass line, first", () => {
  const s = S.storyFrom(j(), facts({ mentionsThis: true }), cl);
  assert.equal(s.checked[0].status, "pass"); assert.match(s.checked[0].text, /this exact contract/);
});
await t("a copy: the site names another token with this ticker and not this one → FAKE, 12 at most", () => {
  const s = S.storyFrom(j({ word: "REAL", score: 90 }), facts({ otherTokens: [{ address: "0x1111111111111111111111111111111111111111", symbol: "ABC", name: "Abc" }] }), cl);
  assert.equal(s.word, "FAKE"); assert.ok(s.score <= 12, `score ${s.score}`); assert.match(s.headline, /^A copy/); assert.equal(s.checked[0].status, "fail");
});
await t("a borrowed name stays at PARTLY REAL or below", () => {
  const s = S.storyFrom(j({ word: "REAL", score: 88, borrowedName: true }), facts(), cl);
  assert.equal(s.word, "PARTLY REAL"); assert.ok(s.score <= 59);
});
await t("not seen working: PARTLY REAL 48 at most; partly seen: MOSTLY REAL 68 at most; seen: unchanged", () => {
  const no = S.storyFrom(j({ word: "MOSTLY REAL", score: 70, seenWorking: "no" }), facts(), cl);
  assert.equal(no.word, "PARTLY REAL"); assert.ok(no.score <= 48);
  const partly = S.storyFrom(j({ word: "MOSTLY REAL", score: 74, seenWorking: "partly" }), facts(), cl);
  assert.equal(partly.word, "MOSTLY REAL"); assert.equal(partly.score, 68);
  const yes = S.storyFrom(j({ word: "MOSTLY REAL", score: 70, seenWorking: "yes" }), facts(), cl);
  assert.equal(yes.word, "MOSTLY REAL"); assert.equal(yes.score, 70);
});
await t("a meme with no product claim (n/a) can be REAL", () => {
  const s = S.storyFrom(j({ word: "REAL", score: 84, seenWorking: "n/a", core: "A meme about a cat" }), facts(), cl);
  assert.equal(s.word, "REAL"); assert.equal(s.score, 84);
});
await t("a ceiling never raises a worse word", () => {
  const s = S.storyFrom(j({ word: "HOLLOW", score: 25, borrowedName: true, seenWorking: "no" }), facts(), cl);
  assert.equal(s.word, "HOLLOW"); assert.equal(s.score, 25);
});
await t("coin side: a contradicted key claim → 45 at most; an unsellable coin or pulled liquidity → SCAM", () => {
  const base = S.storyFrom(j({ word: "REAL", score: 85 }), facts(), cl);
  const lied = S.storyWithCoin(base, { claimsPart: { claims: [{ type: "lp", status: "contradicted", quote: "LP burned forever" }] } });
  assert.equal(lied.word, "PARTLY REAL"); assert.ok(lied.score <= 45); assert.match(lied.rules.at(-1), /LP burned forever/);
  assert.equal(S.storyWithCoin(base, { unsellable: true }).word, "SCAM");
  assert.ok(S.storyWithCoin(base, { pulled: true }).score <= 8);
  assert.deepEqual(S.storyWithCoin(base, {}), base);
});
await t("judge lines keep only http(s) links and at most 8 lines", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ status: i % 2 ? "pass" : "odd", text: `line ${i}`, url: i === 0 ? "javascript:alert(1)" : `https://coin.example/${i}` }));
  const s = S.storyFrom(j({ checked: many }), facts(), cl);
  assert.ok(s.checked.length <= 8); assert.equal(s.checked[0].url, null); assert.equal(s.checked[0].status, "warn");
});
await t("coin claims: unconfirmed → MOSTLY REAL 74 at most; contradicted → PARTLY REAL 45 at most; confirmed or none → unchanged", () => {
  const un = S.storyFrom(j({ word: "REAL", score: 86, coinClaims: "unconfirmed" }), facts(), cl);
  assert.equal(un.word, "MOSTLY REAL"); assert.ok(un.score <= 74);
  const co = S.storyFrom(j({ word: "REAL", score: 86, coinClaims: "contradicted" }), facts(), cl);
  assert.equal(co.word, "PARTLY REAL"); assert.ok(co.score <= 45);
  assert.equal(S.storyFrom(j({ word: "REAL", score: 86, coinClaims: "confirmed" }), facts(), cl).score, 86);
  assert.equal(S.storyFrom(j({ word: "REAL", score: 86, coinClaims: "none" }), facts(), cl).score, 86);
});
await t("two judges: the mean score in the band that holds it, false lines from either kept", () => {
  const a = S.storyFrom(j({ word: "MOSTLY REAL", score: 72, checked: [{ status: "pass", text: "App works", url: "https://coin.example/app" }] }), facts(), cl);
  const b = S.storyFrom(j({ word: "PARTLY REAL", score: 59, checked: [{ status: "fail", text: "Burn figure is wrong", url: "https://coin.example/burn" }] }), facts(), cl);
  const c = S.combine([a, b]);
  assert.equal(c.word, "MOSTLY REAL"); assert.equal(c.score, 66);   // $PONS on 29 Nov: 72 and 59
  assert.deepEqual(c.reads.map((r) => r.word), ["MOSTLY REAL", "PARTLY REAL"]);
  assert.ok(c.checked.some((x) => x.text === "Burn figure is wrong"));
  // where bands overlap, a word a judge used, the stricter first
  const o = S.combine([S.storyFrom(j({ word: "PARTLY REAL", score: 44 }), facts(), cl), S.storyFrom(j({ word: "UNPROVEN", score: 40 }), facts(), cl)]);
  assert.equal(o.word, "UNPROVEN"); assert.equal(o.score, 42);
  const same = S.combine([S.storyFrom(j({ word: "MOSTLY REAL", score: 70 }), facts(), cl), S.storyFrom(j({ word: "MOSTLY REAL", score: 64 }), facts(), cl)]);
  assert.equal(same.word, "MOSTLY REAL"); assert.equal(same.score, 67);
  assert.equal(S.combine([a]).score, 72);
});
await t("the biggest claim: overstated → PARTLY REAL 48 at most; unconfirmed → MOSTLY REAL 68 at most; confirmed → unchanged", () => {
  const ov = S.storyFrom(j({ word: "MOSTLY REAL", score: 66, bigClaim: "overstated" }), facts(), cl);
  assert.equal(ov.word, "PARTLY REAL"); assert.ok(ov.score <= 48);
  const un = S.storyFrom(j({ word: "MOSTLY REAL", score: 76, bigClaim: "unconfirmed" }), facts(), cl);
  assert.equal(un.word, "MOSTLY REAL"); assert.equal(un.score, 68);
  assert.equal(S.storyFrom(j({ word: "MOSTLY REAL", score: 66, bigClaim: "confirmed" }), facts(), cl).score, 66);
});
await t("a bare ticker (no website, no X) reads HOLLOW 20 without a judge", async () => {
  const r = await S.readStory("0x00000000000000000000000000000000000b4e01", { coin: { symbol: "BARE" }, claims: { website: null, x: null, sources: [] } });
  assert.equal(r.status, "scored"); assert.equal(r.word, "HOLLOW"); assert.equal(r.score, 20); assert.ok(r.bare);
});
await t("someone else's site: a platform site naming neither the coin nor its ticker, or a judge's ownSite 'no' backed by the same -> HOLLOW 28 at most", () => {
  const plat = S.storyFrom(j({ word: "PARTLY REAL", score: 59 }), facts({ platformSite: "ponsfamily.com" }), cl);
  assert.equal(plat.word, "HOLLOW"); assert.ok(plat.score <= 28);
  assert.equal(S.storyFrom(j({ word: "PARTLY REAL", score: 59 }), facts({ platformSite: "ponsfamily.com", mentionsThis: true }), cl).word, "PARTLY REAL");
  const other = S.storyFrom(j({ word: "PARTLY REAL", score: 50, ownSite: "no" }), facts(), cl);
  assert.equal(other.word, "HOLLOW"); assert.ok(other.score <= 28);
  assert.equal(S.storyFrom(j({ word: "MOSTLY REAL", score: 66, ownSite: "no" }), facts({ mentionsTicker: true }), cl).score, 66);
  assert.equal(S.storyFrom(j({ word: "MOSTLY REAL", score: 66, coinRole: "none" }), facts(), cl).score, 66);
});
await t("coin side: a bare ticker whose coin reads 15 or under is a SCAM; a higher coin score keeps HOLLOW", async () => {
  const bare = await S.readStory("0x00000000000000000000000000000000000b4e02", { coin: { symbol: "RUGX" }, claims: { website: null, x: null, sources: [] } });
  assert.equal(S.storyWithCoin(bare, { coinScore: 6 }).word, "SCAM");
  assert.equal(S.storyWithCoin(bare, { coinScore: 60 }).word, "HOLLOW");
});
await t("coin side: fees that eat half a sale read SCAM with the fee named", () => {
  const s = S.storyWithCoin(S.storyFrom(j({ word: "HOLLOW", score: 20 }), facts(), cl), { unsellable: "85% of a sale is lost to fees and taxes, so selling is all but blocked" });
  assert.equal(s.word, "SCAM"); assert.ok(s.score <= 8); assert.match(s.rules.at(-1), /85%/);
});
await t("a scored story is kept on disk and comes back after a restart (memory emptied)", async () => {
  const { mkdtempSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
  const { initStore } = await import("../server/store.mjs");
  const store = await initStore(mkdtempSync(join(tmpdir(), "troya-story-")));
  S.initStory(store);
  const A = "0x00000000000000000000000000000000000b4e03";
  const r = await S.readStory(A, { coin: { symbol: "DISK" }, claims: { website: null, x: null, sources: [] } });
  assert.equal(r.status, "scored");
  S._test.memo.clear();
  assert.equal(S.storyCached(A), null);
  const back = await S.storyFromDisk(A);
  assert.equal(back?.word, "HOLLOW"); assert.ok(S.storyCached(A));
  S.initStory(null);
});
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
