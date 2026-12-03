// Pons v3 launches end to end on a local Robinhood Chain fork (anvil), with PONS_LAUNCH_VERSION=3: the v3 fee splitter
// factory, Launch on X from an Agent Wallet with the initial buy inside launchTokenInstant, a non-holder launch through a
// v3 splitter, trading in the coin's v4 pool, Pons's relay sweeping the hook into the v3 escrow, the Creator desk's
// collect, a web launch recorded, and the flag switched back to v2.
// Nothing touches mainnet: every RPC points at the fork.
//   anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8547 --chain-id 4663 --no-storage-caching
//   (cd contracts && forge build)      the test trades through contracts/out/…/V4Swapper.json
//   node tools/launch-v3-fork-test.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCipheriv, randomBytes } from "node:crypto";

const FORK = process.env.FORK_RPC || "http://127.0.0.1:8547";
process.env.ROBINHOOD_RPCS = FORK;
process.env.ROBINHOOD_RPC = FORK;
process.env.RPC_TIMEOUT_MS = "60000";
process.env.PONS_LAUNCH_VERSION = "3";
delete process.env.TROYA_NO_BROADCAST;
process.env.RECORD = "0";
const DATA = await mkdtemp(join(tmpdir(), "troya-launch-v3-fork-"));
process.env.DATA_DIR = DATA;
process.env.SITE_URL = "https://troya.codes";

const { JsonRpcProvider, Wallet, ContractFactory, Interface, parseEther, getAddress, AbiCoder } = await import("ethers");
const provider = new JsonRpcProvider(FORK, 4663, { staticNetwork: true });
assert.equal(Number((await provider.getNetwork()).chainId), 4663, "the fork must be Robinhood Chain");
const anvil = (m, p) => provider.send(m, p);
const fund = (a, eth) => anvil("anvil_setBalance", [a, "0x" + parseEther(String(eth)).toString(16)]);
const rawBal = async (a) => BigInt(await provider.send("eth_getBalance", [a, "latest"]));

const ROOT = new URL("..", import.meta.url).pathname;
const { initStore } = await import(ROOT + "server/store.mjs");
const store = await initStore(DATA);
const router = { get() {}, post() {}, put() {}, delete() {} };
const ctx = { store, dataDir: DATA };
for (const m of ["robinhood", "policy", "journal", "agentwallet", "holders", "launch", "record"]) { const mod = await import(ROOT + `server/${m}.mjs`); if (mod.register) await mod.register(router, ctx); }
const L = await import(ROOT + "server/launch.mjs");
const R = await import(ROOT + "server/robinhood.mjs");
const { ADDR } = R;

let n = 0;
const ok = (name) => { n++; console.log("ok -", name); };
const ESCROW_V3 = ADDR.ponsEscrowV3, HOOK = ADDR.ponsHookV3;
const RELAY = "0x6a01D2e83C153e098AeF56814240393bb689Ca13", RELAY_CALLER = "0x49BbF2b70955Fb3a106e084D4BFDa92d334573d2";
const pons3 = new Interface(["function getLaunchedToken(address token) view returns (tuple(address token,address curve,address deployer,address creatorFeeRecipient,address pairToken,uint256 graduationThreshold,uint24 poolFee,int24 tickSpacing,uint16 creatorTaxBps,bool buybackEnabled,uint8 phase,uint256 sweptQuote,uint256 sweptTokens,uint256 sweptAt,bool exists))"]);
const info = async (t) => pons3.decodeFunctionResult("getLaunchedToken", await provider.call({ to: ADDR.ponsFactoryV3, data: pons3.encodeFunctionData("getLaunchedToken", [t]) }))[0];
const erc = new Interface(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const balOf = async (t, a) => BigInt(erc.decodeFunctionResult("balanceOf", await provider.call({ to: t, data: erc.encodeFunctionData("balanceOf", [a]) }))[0]);
const escI = new Interface(["function balanceOf(address) view returns (uint256)"]);
const escrowBal = async (a) => BigInt(escI.decodeFunctionResult("balanceOf", await provider.call({ to: ESCROW_V3, data: escI.encodeFunctionData("balanceOf", [a]) }))[0]);

/* ---------- both splitter factories on the fork, from the tested build ---------- */
const deployer = Wallet.createRandom().connect(provider);
const treasury = Wallet.createRandom().address;
await fund(deployer.address, 1);
const build = JSON.parse(await readFile(ROOT + "public/agent/desk/troya-fee-splitter.json", "utf8"));
const f2 = await new ContractFactory(build.abi, build.bytecode, deployer).deploy(L.PONS_ESCROW, treasury, deployer.address, { nonce: 0 });
await f2.waitForDeployment();
const f3 = await new ContractFactory(build.abi, build.bytecode, deployer).deploy(ESCROW_V3, treasury, deployer.address, { nonce: 1 });
await f3.waitForDeployment();
const FACTORY2 = await f2.getAddress(), FACTORY3 = await f3.getAddress();
assert.equal(getAddress(await f3.escrow()), ESCROW_V3);
await store.writeJson("fee-splitter.json", { factory: FACTORY2, treasury, factoryV3: FACTORY3, v3: { factory: FACTORY3, treasury } });
assert.equal(await L.splitterFactory(), FACTORY2); assert.equal(await L.splitterFactory(3), FACTORY3);
ok(`v2 factory ${FACTORY2} and v3 factory ${FACTORY3} (escrow ${ESCROW_V3}) on the fork, both registered`);

/* ---------- owners with Agent Wallets: H holds 1.5M $TROYA, M holds none ---------- */
const master = Buffer.from((await readFile(join(DATA, "master.key"), "utf8")).trim(), "hex");
function encrypt(pk, owner) {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", master, iv);
  c.setAAD(Buffer.from(owner.toLowerCase()));
  const ct = Buffer.concat([c.update(pk, "utf8"), c.final()]);
  return { iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("hex") };
}
const H = Wallet.createRandom().address, M = Wallet.createRandom().address;
const awH = Wallet.createRandom(), awM = Wallet.createRandom();
await store.writeJson("agentwallets.json", {
  [H.toLowerCase()]: { address: awH.address, enc: encrypt(awH.privateKey, H), createdAt: Date.now(), enabled: true, caps: { perTradeUsd: 100, dailyUsd: 250 } },
  [M.toLowerCase()]: { address: awM.address, enc: encrypt(awM.privateKey, M), createdAt: Date.now(), enabled: true, caps: { perTradeUsd: 100, dailyUsd: 250 } },
});
await fund(awH.address, 0.05); await fund(awM.address, 0.05);
const TROYA = "0x1FA81ddaAAc83240803B3F2d20595E40Edc1a074", PM = ADDR.poolManager;
await anvil("anvil_impersonateAccount", [PM]); await fund(PM, 1);
await (await (await provider.getSigner(PM)).sendTransaction({ to: TROYA, data: erc.encodeFunctionData("transfer", [H, parseEther("1500000")]) })).wait();
await anvil("anvil_stopImpersonatingAccount", [PM]);
ok("holder H has 1.5M $TROYA, M has none; both Agent Wallets hold 0.05 ETH");

/* ---------- plan() picks the v3 factory ---------- */
const pM = await L.plan({ owner: M, source: "web", creatorTaxBps: 0 });
assert.equal(pM.version, 3); assert.equal(pM.split, true); assert.equal(getAddress(pM.factory), FACTORY3);
assert.equal(getAddress(await f3.predict(M, pM.troyaBps, pM.salt)), getAddress(pM.recipient), "the recipient is the v3 factory's splitter");
ok(`plan() with PONS_LAUNCH_VERSION=3: version 3, a splitter from the v3 factory (${pM.recipient})`);

/* ---------- Launch on X, holder, with an initial buy inside the launch ---------- */
await store.writeJson("x-links.json", { [H.toLowerCase()]: { id: "111", username: "holder" }, [M.toLowerCase()]: { id: "333", username: "everyone" } });
await store.writeJson("launch-prefs.json", { [H.toLowerCase()]: { x: true }, [M.toLowerCase()]: { x: true } });
await store.writeJson("x-state.json", { launch: "live" });
L._setLogoFetcher(async () => "https://troya.codes/img/logo-3d-hd.png");
const IMG = "https://pbs.twimg.com/media/test.jpg";
{
  // warm the fork: the first simulation pulls a lot of state
  for (let i = 0; i < 8; i++) {
    const w = await R.buildLaunchTx({ creator: awH.address, name: "Warm", symbol: "WARM", logo: "", creatorTaxBps: 100, feeRecipient: H, devBuyEth: 0.01 }).catch((e) => ({ simulation: { ok: false, error: e.message } }));
    if (w.simulation.ok) break;
    await new Promise((res) => setTimeout(res, 2000));
  }
}
const ethBefore = await rawBal(awH.address);
let r = await L.fromX({ tweetId: "v3-1", authorId: "111", text: "@Troyaagent launch V3 Horse $VTHREE tax 1% buy 0.01", mediaUrl: IMG });
assert.ok(r.launch?.token, `launched: ${r.reply}`);
console.log("   reply:", r.reply);
let li = await info(r.launch.token);
assert.equal(getAddress(li.creatorFeeRecipient), H, "holder: the creator fee goes to the holder's own wallet");
assert.equal(getAddress(li.deployer), awH.address, "sent by the Agent Wallet");
assert.equal(li.curve, "0x0000000000000000000000000000000000000000", "no curve");
assert.equal(Number(li.creatorTaxBps), 100);
const rec = (await store.readJson("launches.json", [])).find((x) => x.token === r.launch.token);
assert.equal(rec.version, 3); assert.ok(/^0x[0-9a-f]{64}$/.test(rec.poolId)); assert.equal(rec.curve, null);
assert.equal(r.launch.initialBuy?.executed, true); assert.equal(r.launch.initialBuy.inLaunch, true);
assert.equal(r.launch.initialBuy.hash, r.launch.tx, "the buy is the launch transaction itself");
const heldH = await balOf(r.launch.token, awH.address);
const expect = R.instantDevBuy((await R.launchMenu(true)).configs[0], parseEther("0.01")).tokensOutRaw;
assert.ok(heldH >= (expect * 999n) / 1000n && heldH <= (expect * 1001n) / 1000n, `held ${heldH} vs expected ${expect}`);
const lt = await provider.getTransaction(r.launch.tx);
assert.equal(lt.value, parseEther("0.0105"), "one transaction: 0.0005 launch fee + 0.01 buy");
assert.equal(Number(await provider.getTransactionCount(awH.address)), lt.nonce + 1, "no second transaction (no separate buy)");
assert.match(r.reply, /Initial buy of 0\.01 ETH done/); assert.match(r.reply, /MC ~\$/);
ok(`Launch on X (holder, v3): $VTHREE ${r.launch.token} in one transaction of 0.0105 ETH, ${(Number(heldH) / 1e18).toFixed(0)} coins bought inside it (exact maths), no separate buy, MC in the reply`);
void ethBefore;

/* ---------- a non-holder's launch goes through a v3 splitter ---------- */
const out = await L.launchWithAgentWallet({ owner: M, name: "Split V3", symbol: "SPLITV", logo: "https://troya.codes/img/logo-3d-hd.png", creatorTaxBps: 200, source: "tg", ref: "tg:v3" });
assert.ok(out.ok, JSON.stringify(out).slice(0, 300));
li = await info(out.launch.token);
assert.equal(out.launch.split, true); assert.equal(out.launch.troyaBps, 370); assert.equal(out.launch.version, 3);
assert.equal(getAddress(out.launch.factory), FACTORY3, "the record names the v3 factory");
assert.equal(getAddress(li.creatorFeeRecipient), getAddress(out.launch.recipient));
assert.equal(getAddress(await f3.predict(M, 370, out.launch.salt)), getAddress(li.creatorFeeRecipient), "Pons stored the v3 factory's splitter");
ok(`non-holder launch (v3): $SPLITV ${out.launch.token}, creator fee to the v3 splitter ${out.launch.recipient}`);

/* ---------- trade in the v4 pool, let Pons's relay sweep, collect from the Creator desk ---------- */
await anvil("evm_increaseTime", [900]); await anvil("anvil_mine", ["0x64"]);
let swapArt;
try { swapArt = JSON.parse(await readFile(ROOT + "contracts/out/TroyaFeeSplitterV3Fork.t.sol/V4Swapper.json", "utf8")); }
catch { throw new Error("run `forge build` in contracts/ first (the test trades through its V4Swapper)"); }
const trader = Wallet.createRandom().connect(provider);
await fund(trader.address, 5);
const swapper = await new ContractFactory(swapArt.abi, swapArt.bytecode.object, trader).deploy({ nonce: 0 });
await swapper.waitForDeployment();
const key = [ "0x0000000000000000000000000000000000000000", out.launch.token, 0, 200, HOOK ];
await (await swapper.buy(key, trader.address, { value: parseEther("2"), nonce: 1 })).wait();
const got = await balOf(out.launch.token, trader.address);
await (await trader.sendTransaction({ to: out.launch.token, data: erc.encodeFunctionData("approve", [await swapper.getAddress(), got]), nonce: 2 })).wait();
await (await swapper.sell(key, got, trader.address, { nonce: 3 })).wait();
const pre = await L.creatorFees(M);
const pc = pre.coins.find((c) => c.token.toLowerCase() === out.launch.token.toLowerCase());
assert.equal(pc.version, 3); assert.ok(pc.pendingEth > 0, JSON.stringify(pc)); assert.equal(pc.yoursEth, 0); assert.equal(pc.txs.length, 0, "nothing to send before Pons sweeps");
assert.ok(pre.pendingEth > 0);
ok(`Creator desk before Pons's sweep: ${pc.pendingEth.toFixed(6)} ETH of the creator's waits in the hook, nothing claimable, no transaction offered`);
await anvil("anvil_impersonateAccount", [RELAY_CALLER]); await fund(RELAY_CALLER, 1);
await (await (await provider.getSigner(RELAY_CALLER)).sendTransaction({ to: RELAY, data: "0x02c2d838" + pc.poolId.slice(2) })).wait();
await anvil("anvil_stopImpersonatingAccount", [RELAY_CALLER]);
const credited = await escrowBal(out.launch.recipient);
assert.ok(credited > 0n, "the relay credited the splitter in the v3 escrow");
const post = await L.creatorFees(M);
const qc = post.coins.find((c) => c.token === pc.token);
assert.ok(qc.yoursEth > 0 && qc.pendingEth < 1e-12, JSON.stringify(qc));
assert.equal(qc.txs.length, 1); assert.equal(getAddress(qc.txs[0].to), FACTORY3);
const m0 = await rawBal(M), t0 = await rawBal(treasury);
const collector = Wallet.createRandom().connect(provider); await fund(collector.address, 1);
await (await collector.sendTransaction({ to: qc.txs[0].to, data: qc.txs[0].data, nonce: 0 })).wait();
const toM = (await rawBal(M)) - m0, toT = (await rawBal(treasury)) - t0;
assert.equal(toM + toT, credited); assert.equal(toT, ((toM + toT) * 370n) / 10_000n, "exact split");
const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 0.001 + 1e-12;
assert.ok(near(Number(toM) / 1e18, qc.yoursEth), `creator got ${Number(toM) / 1e18}, the desk said ${qc.yoursEth}`);
assert.ok(near(Number(toM) / 1e18, pc.pendingEth), `the pending figure before the sweep (${pc.pendingEth}) was what the creator got`);
assert.equal(await escrowBal(out.launch.recipient), 0n);
ok(`relay sweep → v3 escrow ${(Number(credited) / 1e18).toFixed(6)} ETH → the desk's one collect paid the creator ${(Number(toM) / 1e18).toFixed(6)} and Troya ${(Number(toT) / 1e18).toFixed(6)} (exact 3.7%)`);

/* ---------- a web launch (the creator's own wallet) recorded ---------- */
const W = Wallet.createRandom().connect(provider);
await fund(W.address, 1);
const pW = await L.plan({ owner: W.address, creatorTaxBps: 0, name: "Web V3", symbol: "WEBV", source: "web" });
const bW = await R.buildLaunchTx({ creator: W.address, name: "Web V3", symbol: "WEBV", logo: "https://troya.codes/img/logo-3d-hd.png", creatorTaxBps: 0, feeRecipient: pW.recipient, devBuyEth: 0.005, version: pW.version });
assert.ok(bW.simulation.ok, bW.simulation.error);
const sent = await W.sendTransaction({ to: bW.to, data: bW.data, value: BigInt(bW.value), nonce: 0 });
await sent.wait();
const wr = await L.recordWeb({ hash: sent.hash, owner: W.address });
assert.equal(wr.launch.version, 3); assert.equal(wr.launch.split, true); assert.equal(getAddress(wr.launch.factory), FACTORY3);
assert.ok((await balOf(wr.launch.token, W.address)) > 0n, "the web dev buy paid out to the creator's wallet");
ok(`web launch (v3) recorded: $WEBV ${wr.launch.token}, split through the v3 factory, dev buy in the same transaction`);

/* ---------- the board, the flag switched back ---------- */
process.env.PONS_LAUNCH_VERSION = "2";
const p2 = await L.plan({ owner: M, source: "web", creatorTaxBps: 0 });
assert.equal(p2.version, 2); assert.equal(getAddress(p2.factory), FACTORY2);
await assert.rejects(R.buildLaunchTx({ creator: awM.address, name: "X", symbol: "X", logo: "", feeRecipient: pM.recipient, version: 3 }), /switched Pons versions/);
const again = await L.creatorFees(M);
assert.ok(again.coins.some((c) => c.version === 3), "v3 coins stay on the Creator desk after switching back");
ok("flag back to 2: plan() uses the v2 factory again, a v3 plan is refused by the v2 build, v3 coins stay on the Creator desk");

console.log(`\n${n}/${n} passed · data ${DATA}`);
process.exit(0);
