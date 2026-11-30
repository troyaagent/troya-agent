// F86 Lotus (V11 Penelope, 30 Nov 2026): a yield X-ray for the Morpho vaults on Robinhood Chain. The lotus-eaters forgot to
// go home because the fruit tasted so sweet; a yield number can do the same. For every vault with at least $1,000 in it
// (Morpho's public API, Vault V2): the advertised APY, what is left after the curator's fee, and plain flags for what to ask
// before depositing: a yield far above the rest, a vault too small for its number to mean much, money sitting idle.
// Incentives paid outside Morpho (Merkl campaigns) do not appear in Morpho's API, so they are not counted here: an app that
// shows a higher number than this list is likely adding them. Read only. GET /api/lotus.
let memo = { at: 0, v: null };
const pct = (x) => Math.round((Number(x) || 0) * 10000) / 100;

export async function lotus() {
  if (memo.v && Date.now() - memo.at < 15 * 60_000) return memo.v;
  const query = "{ vaultV2s(first: 100, orderBy: TotalAssetsUsd, orderDirection: Desc, where: { chainId_in: [4663] }) { items { address name symbol asset { symbol } totalAssetsUsd apy netApy performanceFee rewards { supplyApr } } } }";
  const r = await fetch("https://blue-api.morpho.org/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(20_000) }).then((x) => x.json()).catch(() => null);
  const items = (r?.data?.vaultV2s?.items || []).filter((v) => (v.totalAssetsUsd || 0) >= 1000);
  if (!items.length) return memo.v || { vaults: [], note: "Morpho's API did not answer; try again in a minute." };
  // the yardstick: the median APY of the USDG vaults big enough to matter ($50k and up)
  const big = items.filter((v) => v.asset?.symbol === "USDG" && v.totalAssetsUsd >= 50_000 && v.apy > 0).map((v) => v.apy).sort((a, b) => a - b);
  const median = big.length ? big[Math.floor(big.length / 2)] : null;
  const vaults = items.map((v) => {
    const rewards = (v.rewards || []).reduce((a, x) => a + (x.supplyApr || 0), 0);
    const flags = [];
    if (v.totalAssetsUsd < 10_000 && v.apy > 0) flags.push({ tone: "warn", text: "Tiny vault: with under $10k in it, one deposit or one borrower moves this number a lot." });
    if (median && v.apy > median * 3 && v.totalAssetsUsd >= 10_000) flags.push({ tone: "warn", text: `About ${Math.round(v.apy / median)}x the typical USDG vault here. Find out who borrows and against what before you trust it.` });
    if (!v.apy && v.totalAssetsUsd >= 10_000) flags.push({ tone: "info", text: "Earning nothing right now: the money is sitting idle." });
    if (rewards > 0) flags.push({ tone: "info", text: `${pct(rewards)}% of it is rewards, not interest. Rewards end when the campaign does.` });
    return { name: v.name || v.symbol || "Unnamed vault", asset: v.asset?.symbol || null, address: v.address, tvlUsd: Math.round(v.totalAssetsUsd), apy: pct(v.apy), netApy: pct(v.netApy), curatorFee: v.performanceFee != null ? pct(v.performanceFee) : null, rewardsApy: pct(rewards), flags };
  });
  const v = { chain: "Robinhood Chain", checkedAt: new Date().toISOString(), typicalUsdgApy: median != null ? pct(median) : null, vaults,
    note: "From Morpho's public API (Vault V2), vaults with $1,000 or more. APY is what borrowers pay into the vault; net is what is left after the curator's fee. Incentives paid outside Morpho (such as Merkl campaigns) are not in this list, so an app showing a higher number is likely adding them, and those end when the campaign ends. Not advice." };
  memo = { at: Date.now(), v };
  return v;
}

export async function register(r) {
  r.get("/api/lotus", () => lotus(), { weight: 1 });
}
