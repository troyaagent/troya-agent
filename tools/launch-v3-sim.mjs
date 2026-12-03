// Pons v3 launch side, checked against Robinhood Chain mainnet with read-only calls only (eth_call, eth_estimateGas,
// eth_getTransactionByHash/Receipt, eth_getLogs). Nothing is signed or sent.   node tools/launch-v3-sim.mjs
//   1. the real v3 launch 0x07b5406e… decodes with Troya's launchTokenInstant ABI and re-encodes byte for byte
//   2. launchMenu() reads the v3 factory (5-field config) and states the opening market cap from openingTick
//   3. buildLaunchTx() with PONS_LAUNCH_VERSION=3 builds launchTokenInstant (no dev buy, and a 0.001 ETH dev buy) and its
//      eth_call simulation succeeds; eth_estimateGas from a funded wallet (balance state override) gives the gas
//   4. the dev-buy maths is exact: the same launch with minDevBuyOut 0.01% above the expected coins reverts, at the
//      expected coins it passes
//   5. launchedIn() reads the real v3 launch back (version 3, deployer from topic2, pool id), and the flag unset still
//      builds the v2 launchToken exactly as before
import assert from "node:assert/strict";

const RPC = process.env.ROBINHOOD_SIM_RPC || "https://rpc.mainnet.chain.robinhood.com";
process.env.ROBINHOOD_RPCS = RPC;
const ROOT = new URL("..", import.meta.url).pathname;
const R = await import(ROOT + "server/robinhood.mjs");
const L = await import(ROOT + "server/launch.mjs");
const { Interface, parseEther, Wallet } = await import("ethers");
const raw = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.data = j.error.data; throw e; }
  return j.result;
};
let n = 0;
const ok = (name) => { n++; console.log("ok -", name); };

/* 1 · the real launch, decoded and re-encoded */
const REAL = "0x07b5406eca60221b56c2258b0ebdeab7ec551d8d572410167cf4790911644a80";
const tx = await raw("eth_getTransactionByHash", [REAL]);
const I = R.iface.ponsFactoryV3;
const d = I.parseTransaction({ data: tx.input, value: tx.value });
assert.equal(d.name, "launchTokenInstant");
assert.equal(d.selector, "0xf7c32e02");
assert.equal(I.encodeFunctionData(d.fragment, d.args), tx.input, "re-encoding must give the same calldata");
assert.equal(tx.to.toLowerCase(), R.ADDR.ponsFactoryV3.toLowerCase());
console.log(`   ${d.args[0].name} $${d.args[0].symbol} · tax ${d.args[0].creatorTaxBps} bps · config ${d.args[1]} · pair ${d.args[2]} · devBuyQuote ${d.args[3]} · minDevBuyOut ${d.args[4]} · value ${BigInt(tx.value)} wei`);
ok("the real v3 launch 0x07b5406e decodes with launchTokenInstant (0xf7c32e02) and re-encodes byte for byte");

/* 2 · the v3 menu */
process.env.PONS_LAUNCH_VERSION = "3";
const menu = await R.launchMenu(true);
assert.equal(menu.version, 3);
assert.equal(menu.factory, R.ADDR.ponsFactoryV3);
const c0 = menu.configs[0];
assert.ok(c0 && c0.openingTick === -202000 && c0.tickSpacing === 200 && c0.poolFee === 0, JSON.stringify(c0));
assert.ok(Math.abs(c0.startMcapEth - 1.6886) < 0.001, `start ${c0.startMcapEth}`);
assert.equal(menu.gradMcapUsd, null);
console.log(`   fee ${menu.launchFeeEth} ETH · supply ${c0.supply} · openingTick ${c0.openingTick} → opens at ${c0.startMcapEth.toFixed(4)} ETH market cap${menu.startMcapUsd ? ` (~$${menu.startMcapUsd})` : ""} · snipe ${menu.snipeTaxStartBps} bps for ${menu.snipeTaxSeconds} s · hook fee ${menu.hookFeeBps} bps, creator ${menu.creatorShareOfHookFee * 100}%`);
ok("launchMenu() reads the v3 factory's 5-field config and puts the start in market-cap terms");

/* 3 · the launch Troya builds, simulated */
const creator = Wallet.createRandom().address, recipient = Wallet.createRandom().address;
const base = { creator, name: "Troya V3 Sim", symbol: "TV3SIM", logo: "https://troya.codes/img/logo-3d-128.png", description: "simulation only", website: "https://troya.codes", creatorTaxBps: 200, feeRecipient: recipient };
const funded = { [creator]: { balance: "0x" + parseEther("10").toString(16) } };
async function gasOf(b) {
  try { return BigInt(await raw("eth_estimateGas", [{ from: creator, to: b.to, data: b.data, value: "0x" + BigInt(b.value).toString(16) }, "latest", funded])); }
  catch (e) { return `estimateGas refused (${e.message})`; }
}
const plain = await R.buildLaunchTx({ ...base });
assert.equal(plain.version, 3);
assert.equal(plain.to, R.ADDR.ponsFactoryV3);
assert.equal(plain.data.slice(0, 10), "0xf7c32e02");
assert.equal(BigInt(plain.value), BigInt(menu.launchFeeWei), "no dev buy: value is exactly the launch fee");
assert.ok(plain.simulation.ok, plain.simulation.error);
const pd = I.decodeFunctionData("launchTokenInstant", plain.data);
assert.equal(pd[0].creatorFeeRecipient, recipient); assert.equal(Number(pd[0].creatorTaxBps), 200); assert.equal(pd[2], "0x0000000000000000000000000000000000000000"); assert.equal(pd[3], 0n); assert.equal(pd[4], 0n);
console.log(`   no buy: value ${plain.value} wei · predicted coin ${plain.predicted.token} · position ${plain.predicted.positionId} · pool ${plain.predicted.poolId.slice(0, 18)}… · gas ${await gasOf(plain)}`);
ok("buildLaunchTx (v3, no dev buy) → launchTokenInstant with value = launch fee, simulation succeeds");

const withBuy = await R.buildLaunchTx({ ...base, devBuyEth: 0.001 });
assert.ok(withBuy.simulation.ok, withBuy.simulation.error);
assert.equal(BigInt(withBuy.value), BigInt(menu.launchFeeWei) + parseEther("0.001"), "value = launch fee + dev buy");
const bd = I.decodeFunctionData("launchTokenInstant", withBuy.data);
assert.equal(bd[3], parseEther("0.001"));
assert.equal(bd[4], BigInt(withBuy.devBuy.minTokensOut));
console.log(`   0.001 ETH dev buy: value ${withBuy.value} wei · ≈${withBuy.devBuy.tokensOut.toFixed(2)} coins (${withBuy.devBuy.sharePct.toFixed(4)}% of supply), min ${(Number(withBuy.devBuy.minTokensOut) / 1e18).toFixed(2)} · market cap after ${withBuy.devBuy.mcapAfterEth.toFixed(4)} ETH · gas ${await gasOf(withBuy)}`);
ok("buildLaunchTx (v3, 0.001 ETH dev buy) → value = fee + buy, devBuyQuote and minDevBuyOut set, simulation succeeds");

/* 4 · the dev-buy maths is exact (the floor at 99% has room, a floor above the real output reverts) */
const exact = R.instantDevBuy(c0, parseEther("0.001")).tokensOutRaw;
const sim = async (minOut) => R.simulateTx({ from: creator, to: withBuy.to, value: withBuy.value, data: I.encodeFunctionData("launchTokenInstant", [bd[0], bd[1], bd[2], bd[3], minOut]) });
const at = await sim((exact * 9999n) / 10_000n), above = await sim((exact * 10_001n) / 10_000n);
assert.ok(at.ok, `at 99.99% of the expected coins the launch must pass: ${at.error}`);
assert.ok(!above.ok, "at 100.01% of the expected coins the launch must revert");
ok(`dev-buy maths exact to 0.01%: passes at 99.99% of ${(Number(exact) / 1e18).toFixed(2)} coins, reverts at 100.01% (${above.error})`);

const tooMuch = await R.buildLaunchTx({ ...base, devBuyEth: 2 }).then(() => null, (e) => e);
assert.ok(tooMuch && tooMuch.status === 400, "a dev buy over 1 ETH is refused before anything is built");
const stale = await R.buildLaunchTx({ ...base, version: 2 }).then(() => null, (e) => e);
assert.ok(stale && stale.status === 409, "a plan made for v2 is refused by a v3 build");
ok("a dev buy above 1 ETH and a plan made for the other Pons version are refused");

/* 5 · reading launches back, and the flag unset */
const got = await L.launchedIn(REAL);
assert.equal(got.version, 3); assert.equal(got.curve, null);
assert.equal(got.deployer.toLowerCase(), tx.from.toLowerCase());
assert.equal(got.hook, R.ADDR.ponsHookV3);
const ps = await R.ponsState(got.token);
assert.equal(got.poolId, ps.poolId, "launchedIn's pool id matches ponsState's");
console.log(`   ${got.token} · deployer ${got.deployer} · recipient ${got.recipient} · tax ${got.creatorTaxBps} bps · pool ${got.poolId.slice(0, 18)}… · position ${got.positionId}`);
ok("launchedIn() reads a real v3 launch: version 3, deployer from topic2, hook, pool id, position");

delete process.env.PONS_LAUNCH_VERSION;
assert.equal(R.ponsLaunchVersion(), 2);
const v2menu = await R.launchMenu(true);
assert.equal(v2menu.factory, R.ADDR.ponsFactory); assert.equal(v2menu.version, undefined);
const v2 = await R.buildLaunchTx({ ...base });
assert.equal(v2.to, R.ADDR.ponsFactory);
assert.equal(v2.version, undefined);
assert.equal(R.iface.ponsFactory.parseTransaction({ data: v2.data }).name, "launchToken");
assert.ok(v2.simulation.ok, v2.simulation.error);
const v2buy = await R.buildLaunchTx({ ...base, devBuyEth: 0.001 });
assert.equal(BigInt(v2buy.value), BigInt(v2menu.launchFeeWei), "v2 ignores devBuyEth: the buy stays a separate transaction");
ok("PONS_LAUNCH_VERSION unset: launchMenu and buildLaunchTx are the v2 ones (launchToken, curve, simulation ok)");

console.log(`\n${n} checks passed`);
process.exit(0);
