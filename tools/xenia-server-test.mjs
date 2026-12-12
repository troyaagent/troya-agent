// F75 Xenia, the server side on a Robinhood Chain fork: the module and its setup helper deployed on the fork, then every
// transaction /api/xenia/build hands a wallet is sent as that wallet would send it, and /api/xenia reads the result back:
// create (a Safe made, the module enabled, the rules written, the Agent Wallet granted), the owner's Safes found from the
// module's events, a trade by the agent through KyberSwap, stop by one owner, resume and a new grant through the Safe's own
// signature, withdraw. Run: node tools/xenia-server-test.mjs  (starts and stops its own anvil; X_POLL=0, nothing posted)
import { spawn } from "node:child_process";
import { readFileSync, rmSync, readdirSync } from "node:fs";
import { JsonRpcProvider, Wallet, ContractFactory, parseEther, formatUnits } from "ethers";
const assert = (await import("node:assert/strict")).default;

const PORT = 8549, RPCURL = `http://127.0.0.1:${PORT}`;
const FORK = process.env.FORK_RPC || "https://rpc.mainnet.chain.robinhood.com";
const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", KYBER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const KEYS = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"];
const art = (n) => JSON.parse(readFileSync(new URL(`../contracts/out/TroyaXenia.sol/${n}.json`, import.meta.url), "utf8"));

const anvil = spawn(process.env.HOME + "/.foundry/bin/anvil", ["--fork-url", FORK, "--chain-id", "4663", "--port", String(PORT), "--prune-history", "--silent"], { stdio: "ignore" });
const stopAnvil = () => { try { anvil.kill("SIGKILL"); } catch {} try { const d = process.env.HOME + "/.foundry/anvil/tmp"; for (const f of readdirSync(d)) if (f.startsWith("anvil-state")) rmSync(`${d}/${f}`, { recursive: true, force: true }); } catch {} };
process.on("exit", stopAnvil);
const p = new JsonRpcProvider(RPCURL, 4663, { staticNetwork: true, cacheTimeout: -1 });
for (let i = 0; i < 60; i++) { try { await p.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
const [deployer, owner, agent] = KEYS.map((k) => new Wallet(k, p));
const startBlock = await p.getBlockNumber();
const X = await new ContractFactory(art("TroyaXenia").abi, art("TroyaXenia").bytecode.object, deployer).deploy();
await X.waitForDeployment();
const H = await new ContractFactory(art("TroyaXeniaSetup").abi, art("TroyaXeniaSetup").bytecode.object, deployer).deploy();
await H.waitForDeployment();

// the server reads only this fork
Object.assign(process.env, { X_POLL: "0", ROBINHOOD_RPCS: RPCURL, ROBINHOOD_WIDE_RPC: RPCURL, XENIA_MODULE: await X.getAddress(), XENIA_SETUP: await H.getAddress(), XENIA_FROM_BLOCK: String(startBlock) });
const routes = {};
const r = { get: (path, fn) => { routes["GET " + path] = fn; }, post: (path, fn) => { routes["POST " + path] = fn; } };
const store = { readJson: async (_f, d) => d, update: async () => {} };
const XS = await import("../server/xenia.mjs");
// api.robinhood.com (the stock desk) is not reachable from every test machine: pin ETH and NVDA with their real feeds
(await import("../server/cattle.mjs"))._testListable([
  { symbol: "ETH", address: "0x0000000000000000000000000000000000000000", feed: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9", feedName: "ETH / USD", maxAge: 172800 },
  { symbol: "NVDA", address: NVDA, feed: "0x321A36e441DfBadA01Aa6f9884F14a344E133D1F", feedName: "NVDA / USD 24/7", maxAge: 172800 }]);
await XS.register(r, { store });
const get = (path, params = {}) => routes["GET " + path]({ params, query: {} });
const build = (body) => routes["POST /api/xenia/build"]({ body });
const sendAs = async (w, tx) => (await w.sendTransaction({ to: tx.to, data: tx.data, value: BigInt(tx.value || "0x0") })).wait();

const info = await get("/api/xenia");
assert.equal(info.deployed, true);
assert.ok(info.assets.some((a) => a.symbol === "NVDA"), "NVDA has a Chainlink feed in the list");
console.log(`  ok /api/xenia: module ${info.module.slice(0, 10)}…, ${info.assets.length} coins with Chainlink feeds`);

// create: one transaction from the owner's wallet
const c = await build({ action: "create", owner: owner.address, agent: agent.address, assets: ["NVDA"], dailyUsd: 20, totalUsd: 40, days: 30, slippagePct: 2 });
assert.equal(c.to.toLowerCase(), XS.SAFE_FACTORY.toLowerCase());
await sendAs(owner, c);
const mine = await get("/api/xenia/owner/:owner", { owner: owner.address });
assert.equal(mine.safes.length, 1);
const v0 = mine.safes[0];
assert.equal(v0.moduleEnabled, true);
assert.equal(v0.threshold, 1);
assert.deepEqual(v0.owners, [owner.address]);
assert.equal(v0.agents.length, 1);
assert.equal(v0.agents[0].agent, agent.address);
assert.equal(v0.agents[0].leftTodayUsd, 20);
assert.equal(v0.kyberAllowed, true);
console.log(`  ok create: Safe ${v0.safe} found from the module's events; agent ${agent.address.slice(0, 8)}… may spend $${v0.agents[0].leftTodayUsd} today, $${v0.agents[0].leftTotalUsd} in all`);
const safe = v0.safe;
await (await owner.sendTransaction({ to: safe, value: parseEther("0.02") })).wait();

// a trade by the agent, the way the Agent Wallet sends it (Kyber route for the Safe, rehearsed, then sent)
const { kyberRoute, kyberBuild } = await import("../server/kyber.mjs");
const amt = parseEther("0.002");
const route = await kyberRoute({ tokenIn: "0x0000000000000000000000000000000000000000", tokenOut: NVDA, amountIn: amt });
assert.equal(route.router.toLowerCase(), KYBER.toLowerCase());
const built = await kyberBuild({ routeSummary: route.routeSummary, router: route.router, sender: safe, recipient: safe, slippageBps: 100 });
const data = XS.xeniaI.encodeFunctionData("trade", [safe, KYBER, "0x0000000000000000000000000000000000000000", NVDA, amt, built.data]);
await p.call({ from: agent.address, to: XS.moduleAddr(), data });
await (await agent.sendTransaction({ to: XS.moduleAddr(), data })).wait();
const v1 = await get("/api/xenia/safe/:safe", { safe });
const nv = v1.assets.find((a) => a.symbol === "NVDA");
assert.ok(Number(nv.balance) > 0);
assert.ok(v1.agents[0].leftTodayUsd < 20);
console.log(`  ok the agent bought ${Number(nv.balance).toFixed(6)} NVDA for the Safe; $${v1.agents[0].leftTodayUsd.toFixed(2)} left today; Safe worth $${v1.valueUsd.toFixed(2)}`);

// stop: one owner, alone; the rehearsal of the next trade names the reason in plain words
await sendAs(owner, await build({ action: "stop", safe }));
assert.equal((await get("/api/xenia/safe/:safe", { safe })).stopped, true);
const why = await p.call({ from: agent.address, to: XS.moduleAddr(), data }).then(() => null, (e) => XS.reasonOf(e));
assert.equal(why, "the Safe's stop switch is on");
console.log(`  ok stopped by the owner; a trade is refused: "${why}"`);

// resume and a new grant: Safe transactions signed by the single owner who sends them
await sendAs(owner, await build({ action: "resume", safe, from: owner.address }));
assert.equal((await get("/api/xenia/safe/:safe", { safe })).stopped, false);
await sendAs(owner, await build({ action: "agent", safe, from: owner.address, agent: agent.address, dailyUsd: 5, totalUsd: 10, days: 7 }));
const v2 = await get("/api/xenia/safe/:safe", { safe });
assert.equal(v2.agents[0].leftTodayUsd, 5);
await assert.rejects(build({ action: "resume", safe, from: agent.address }), /not an owner/);
console.log("  ok resumed and re-granted ($5 a day) through the Safe; the agent cannot ask for a Safe transaction");

// withdraw everything, with the balance the view reports
for (const a of v2.assets.filter((x) => BigInt(x.balanceRaw) > 0n)) await sendAs(owner, await build({ action: "withdraw", safe, from: owner.address, asset: a.address, amount: a.balanceRaw, to: owner.address }));
const v3 = await get("/api/xenia/safe/:safe", { safe });
assert.ok(v3.assets.every((a) => a.balanceRaw === "0"));
console.log("  ok the owner withdrew all of it");
console.log("xenia-server-test: passed");
stopAnvil();
process.exit(0);
