// F75 Xenia on a Robinhood Chain fork: the real Safe v1.4.1 (SafeL2, its proxy factory and fallback handler), the real
// Chainlink feeds (ETH/USD, Robinhood NVDA 24/7), the real KyberSwap router and routes built by Kyber's API for the Safe.
// One transaction makes the Safe, enables the module and writes the rules. Then: a fair ETH → NVDA buy lands in the Safe;
// the same buy routed to someone else is cancelled; the day's cap holds; one owner stops every agent alone; only the
// Safe's own signature resumes; the agent sells back and the allowance is zero again; the agent cannot move the Safe's
// coins any other way; the owner withdraws. Run: node tools/xenia-fork-test.mjs  (starts and stops its own anvil)
import { spawn } from "node:child_process";
import { readFileSync, rmSync, readdirSync } from "node:fs";
import { JsonRpcProvider, Wallet, ContractFactory, Contract, Interface, parseEther, formatUnits, zeroPadValue, ZeroAddress } from "ethers";
const assert = (await import("node:assert/strict")).default;

const PORT = 8548, RPCURL = `http://127.0.0.1:${PORT}`;
const FORK = process.env.FORK_RPC || "https://rpc.mainnet.chain.robinhood.com";
const KYBER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const ETH_FEED = "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9", NVDA_FEED = "0x321A36e441DfBadA01Aa6f9884F14a344E133D1F";
const SAFE_L2 = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762", SAFE_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const FALLBACK = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const KEYS = ["0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"];
const art = (n) => JSON.parse(readFileSync(new URL(`../contracts/out/TroyaXenia.sol/${n}.json`, import.meta.url), "utf8"));
const SAFE_ABI = [
  "function setup(address[] _owners,uint256 _threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)",
  "function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) payable returns (bool)",
  "function isModuleEnabled(address) view returns (bool)", "function getOwners() view returns (address[])", "function nonce() view returns (uint256)",
];
const FACTORY_ABI = ["function createProxyWithNonce(address _singleton,bytes initializer,uint256 saltNonce) returns (address proxy)", "event ProxyCreation(address indexed proxy, address singleton)"];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"];

const anvil = spawn(process.env.HOME + "/.foundry/bin/anvil", ["--fork-url", FORK, "--chain-id", "4663", "--port", String(PORT), "--prune-history", "--silent"], { stdio: "ignore" });
const stopAnvil = () => { try { anvil.kill("SIGKILL"); } catch {} try { const d = process.env.HOME + "/.foundry/anvil/tmp"; for (const f of readdirSync(d)) if (f.startsWith("anvil-state")) rmSync(`${d}/${f}`, { recursive: true, force: true }); } catch {} };
process.on("exit", stopAnvil);
const p = new JsonRpcProvider(RPCURL, 4663, { staticNetwork: true, cacheTimeout: -1 });
for (let i = 0; i < 60; i++) { try { await p.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
const [deployer, owner, agent] = KEYS.map((k) => new Wallet(k, p));
const now = (await p.getBlock("latest")).timestamp;

// the module and the setup helper (one of each serves every Safe)
const X = await new ContractFactory(art("TroyaXenia").abi, art("TroyaXenia").bytecode.object, deployer).deploy();
await X.waitForDeployment();
const H = await new ContractFactory(art("TroyaXeniaSetup").abi, art("TroyaXeniaSetup").bytecode.object, deployer).deploy();
await H.waitForDeployment();
const xAddr = await X.getAddress(), hAddr = await H.getAddress();

// one transaction: a 1-of-1 Safe owned by `owner`, the module enabled, the rules written ($20 a day, $40 in all, 2% guard)
const rules = [200, [ZeroAddress, NVDA], [ETH_FEED, NVDA_FEED], [86400 * 3, 86400 * 3], [KYBER], agent.address, parseEther("20"), parseEther("40"), BigInt(now + 30 * 86400)];
const enableData = H.interface.encodeFunctionData("enable", [xAddr, rules]);
const safeIf = new Interface(SAFE_ABI);
const init = safeIf.encodeFunctionData("setup", [[owner.address], 1, hAddr, enableData, FALLBACK, ZeroAddress, 0, ZeroAddress]);
const factory = new Contract(SAFE_FACTORY, FACTORY_ABI, owner);
const rc = await (await factory.createProxyWithNonce(SAFE_L2, init, BigInt(now))).wait();
const safeAddr = rc.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "ProxyCreation").args.proxy;
const safe = new Contract(safeAddr, SAFE_ABI, owner);
assert.equal(await safe.isModuleEnabled(xAddr), true);
assert.deepEqual([...(await safe.getOwners())], [owner.address]);
console.log(`  ok one transaction: Safe ${safeAddr} made (SafeL2 v1.4.1), Xenia enabled, rules written`);
await (await owner.sendTransaction({ to: safeAddr, value: parseEther("0.05") })).wait();

// a Safe transaction signed by its single owner (the pre-validated signature: r = owner, v = 1, sent by the owner)
const preSig = zeroPadValue(owner.address, 32) + "0".repeat(64) + "01";
const asSafe = (to, data, value = 0n) => safe.execTransaction(to, value, data, 0, 0, 0, 0, ZeroAddress, ZeroAddress, preSig).then((t) => t.wait());

async function route(tokenIn, tokenOut, amountWei, recipient) {
  const h = { accept: "application/json", "x-client-id": "troya" };
  const r = await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountWei}`, { headers: h }).then((x) => x.json());
  if (!r?.data?.routeSummary) throw new Error("Kyber gave no route: " + JSON.stringify(r).slice(0, 200));
  const b = await fetch("https://aggregator-api.kyberswap.com/robinhood/api/v1/route/build", { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ routeSummary: r.data.routeSummary, sender: safeAddr, recipient, slippageTolerance: 100 }) }).then((x) => x.json());
  if (!b?.data?.data) throw new Error("Kyber build failed: " + JSON.stringify(b).slice(0, 200));
  assert.equal(b.data.routerAddress.toLowerCase(), KYBER.toLowerCase());
  return b.data.data;
}
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const nvda = new Contract(NVDA, ERC20, p);
const ag = X.connect(agent);

// 1 a fair buy, for the Safe itself
const amt = parseEther("0.003");
await (await ag.trade(safeAddr, KYBER, ZeroAddress, NVDA, amt, await route(NATIVE, NVDA, amt, safeAddr))).wait();
const got = await nvda.balanceOf(safeAddr);
assert.ok(got > 0n);
const [today1, total1] = await X.allowance(safeAddr, agent.address);
console.log(`  ok 0.003 ETH → ${Number(formatUnits(got, 18)).toFixed(6)} NVDA through Kyber, into the Safe; left today $${Number(formatUnits(today1, 18)).toFixed(2)}, in all $${Number(formatUnits(total1, 18)).toFixed(2)}`);
assert.equal(await nvda.balanceOf(agent.address), 0n);

// 2 the same buy with its output sent elsewhere: the Safe gets nothing, the price guard cancels it
await assert.rejects(ag.trade(safeAddr, KYBER, ZeroAddress, NVDA, amt, await route(NATIVE, NVDA, amt, Wallet.createRandom().address)).then((t) => t.wait()));
console.log("  ok a route paying someone else is cancelled");

// 3 more than what is left today ($20 a day)
const big = parseEther("0.02");
await assert.rejects(ag.trade(safeAddr, KYBER, ZeroAddress, NVDA, big, await route(NATIVE, NVDA, big, safeAddr)).then((t) => t.wait()));
console.log("  ok a buy over the day's cap is refused");

// 4 the agent has no other way in: it is not an owner, and a module call it makes for itself is refused
await assert.rejects(new Contract(safeAddr, SAFE_ABI, agent).execTransaction(agent.address, parseEther("0.01"), "0x", 0, 0, 0, 0, ZeroAddress, ZeroAddress, zeroPadValue(agent.address, 32) + "0".repeat(64) + "01").then((t) => t.wait()));
await assert.rejects(new Contract(safeAddr, ["function execTransactionFromModule(address,uint256,bytes,uint8) returns (bool)"], agent).execTransactionFromModule(agent.address, parseEther("0.01"), "0x", 0).then((t) => t.wait()));
console.log("  ok the agent cannot send from the Safe on its own");

// 5 one owner stops it alone; the owner's own address cannot resume, the Safe's signature does
await (await X.connect(owner).stop(safeAddr)).wait();
const small = parseEther("0.001");
await assert.rejects(ag.trade(safeAddr, KYBER, ZeroAddress, NVDA, small, await route(NATIVE, NVDA, small, safeAddr)).then((t) => t.wait()));
await (await X.connect(owner).resume()).wait();
assert.equal((await X.accounts(safeAddr)).stopped, true);
await asSafe(xAddr, X.interface.encodeFunctionData("resume", []));
assert.equal((await X.accounts(safeAddr)).stopped, false);
console.log("  ok stopped by one owner alone, resumed only by a Safe transaction");

// 6 the agent sells back; the Safe's allowance to the router is zero again
const sellAmt = got / 2n;
await (await ag.trade(safeAddr, KYBER, NVDA, ZeroAddress, sellAmt, await route(NVDA, NATIVE, sellAmt, safeAddr))).wait();
assert.equal(await new Contract(NVDA, ERC20, p).allowance(safeAddr, KYBER), 0n);
console.log(`  ok sold ${Number(formatUnits(sellAmt, 18)).toFixed(6)} NVDA back to ETH, router allowance 0`);

// 7 the owner takes everything out with the Safe's own signature
const nv = await nvda.balanceOf(safeAddr);
await asSafe(NVDA, new Interface(ERC20).encodeFunctionData("transfer", [owner.address, nv]));
const eth = await p.getBalance(safeAddr);
await asSafe(owner.address, "0x", eth);
assert.equal(await p.getBalance(safeAddr), 0n);
assert.equal(await nvda.balanceOf(safeAddr), 0n);
console.log("  ok the owner withdrew all ETH and NVDA");
console.log("xenia-fork-test: passed");
stopAnvil();
process.exit(0);
