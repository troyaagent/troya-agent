// F75 Xenia (V11 Penelope, the winner of Agora round 1 on 7 Dec 2026): the Agent Wallet becomes a guest in the user's own
// Safe. The coins stay in a Safe the user owns (Safe v1.4.1, the canonical SafeL2 on Robinhood Chain); the TroyaXenia module
// (contracts/src/TroyaXenia.sol) lets the user's Agent Wallet key swap only, inside limits the Safe wrote on chain: which
// coins (each with a Chainlink feed), which routers, USD a UTC day and in total, until when, the worst fill against
// Chainlink. Any one owner stops every agent alone; only the Safe's own signature starts it again. Troya never holds the
// coins or the Safe's keys: the Agent Wallet key it keeps can do nothing the module does not allow.
//   GET  /api/xenia                  addresses, the coins a Safe can list (with their feeds), defaults
//   POST /api/xenia/build            the transaction for the owner's wallet: create | stop | resume | agent | withdraw
//   GET  /api/xenia/owner/:owner     that owner's Xenia Safes, read from chain
//   GET  /api/xenia/safe/:safe       one Safe: owners, threshold, rules, agents with what they may still spend, balances
import { Interface, getAddress, isAddress, formatUnits, parseUnits, zeroPadValue, ZeroAddress } from "ethers";
import { HttpError } from "./api.mjs";

export const SAFE_L2 = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
export const SAFE_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
export const SAFE_FALLBACK = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const SCAN = "https://robinhoodchain.blockscout.com";
const addrEnv = (k) => (isAddress(String(process.env[k] || "")) ? getAddress(String(process.env[k])) : null);
export const moduleAddr = () => addrEnv("XENIA_MODULE");
const setupAddr = () => addrEnv("XENIA_SETUP");
const fromBlock = () => Math.max(0, Number(process.env.XENIA_FROM_BLOCK) || 0);

const RULES = "tuple(uint16 maxSlippageBps, address[] assets, address[] feeds, uint32[] maxAges, address[] routers, address agent, uint128 dailyUsd, uint128 totalUsd, uint64 until)";
export const xeniaI = new Interface([
  `function configure(${RULES} r)`, "function setAgent(address agent, uint128 dailyUsd, uint128 totalUsd, uint64 until)", "function stop(address safe)", "function resume()",
  "function trade(address safe, address router, address tokenIn, address tokenOut, uint256 amountIn, bytes data) returns (uint256 spent, uint256 got)",
  "function accounts(address) view returns (bool stopped, uint16 maxSlippageBps, bool configured)", "function assetCount(address) view returns (uint256)", "function assetAt(address, uint256) view returns (address)",
  "function assets(address, address) view returns (address feed, uint32 maxAge, uint8 tokenDecimals, bool listed)", "function routers(address, address) view returns (bool)",
  "function agents(address, address) view returns (uint128 dailyUsd, uint128 totalUsd, uint128 spentToday, uint128 spentTotal, uint64 until, uint32 day)",
  "function allowance(address safe, address agent) view returns (uint256 today, uint256 total)", "function valueUsd(address safe, address asset, uint256 amount) view returns (uint256)",
  "event Configured(address indexed safe, uint16 maxSlippageBps)", "event AgentSet(address indexed safe, address indexed agent, uint128 dailyUsd, uint128 totalUsd, uint64 until)",
  "event Stopped(address indexed safe, address by)", "event Resumed(address indexed safe)",
  "event Traded(address indexed safe, address indexed agent, address router, address tokenIn, address tokenOut, uint256 spent, uint256 got, uint256 usd)",
  "error IsStopped()", "error NotAgent()", "error Expired()", "error RouterNotAllowed()", "error AssetNotListed()", "error SameAsset()", "error BadPrice(address asset)", "error StalePrice(address asset)",
  "error OverDaily(uint256 wouldBe, uint256 dailyUsd)", "error OverBudget(uint256 wouldBe, uint256 totalUsd)", "error SwapFailed()", "error ApproveFailed()", "error SpentTooMuch()",
  "error OtherAssetMoved(address asset)", "error PriceGuard(uint256 got, uint256 minOut)", "error BadConfig()", "error NotOwner()",
]);
const setupI = new Interface([`function enable(address module, ${RULES} r)`]);
export const safeI = new Interface([
  "function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)", "function isModuleEnabled(address) view returns (bool)", "function isOwner(address) view returns (bool)",
]);
const factoryI = new Interface(["function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)"]);
const erc20I = new Interface(["function balanceOf(address) view returns (uint256)", "function transfer(address to, uint256 amount) returns (bool)"]);

const PLAIN = { IsStopped: "the Safe's stop switch is on", NotAgent: "this wallet is not an agent of the Safe", Expired: "the agent's grant has ended", RouterNotAllowed: "the router is not allowed by the Safe",
  AssetNotListed: "a coin is not on the Safe's list", SameAsset: "the two coins are the same", BadPrice: "a Chainlink price is not usable", StalePrice: "a Chainlink price is too old, so nothing trades",
  OverDaily: "it is more than the agent may spend today", OverBudget: "it is more than what is left of the agent's budget", SwapFailed: "the swap itself failed", ApproveFailed: "the coin refused the approval",
  SpentTooMuch: "the router took more than the amount", OtherAssetMoved: "another coin of the Safe would have moved", PriceGuard: "the fill was worse than Chainlink allows (price guard)", NotOwner: "only an owner of the Safe can stop it" };
/** The module's refusal in plain words, from the revert data of a call or a simulation. */
export function reasonOf(e) {
  const data = e?.data || e?.info?.error?.data || e?.error?.data;
  if (typeof data === "string" && data.length >= 10) { try { const pe = xeniaI.parseError(data); if (pe) return PLAIN[pe.name] || pe.name; } catch {} }
  return String(e?.shortMessage || e?.message || "reverted").slice(0, 140);
}

let store = null;
async function call(to, iface, fn, args = []) {
  const r = await import("./robinhood.mjs");
  const raw = await r.rpc("robinhood", "eth_call", [{ to, data: iface.encodeFunctionData(fn, args) }, "latest"], { timeoutMs: 12_000 });
  return iface.decodeFunctionResult(fn, raw);
}
async function logs(topics) {
  const m = moduleAddr();
  if (!m) return [];
  const r = await import("./robinhood.mjs");
  const q = [{ address: m, topics, fromBlock: "0x" + fromBlock().toString(16), toBlock: "latest" }];
  return (await r.rpc("robinhood", "eth_getLogs", q, { only: r.CHAINS.robinhood.wide, timeoutMs: 30_000 })) || [];
}
const topic = (name) => xeniaI.getEvent(name).topicHash;
const pad = (a) => zeroPadValue(getAddress(a), 32).toLowerCase();
const usd18 = (n) => parseUnits(String(Math.max(0, Math.round(Number(n) * 100) / 100)), 18);
const num18 = (v) => Number(formatUnits(v, 18));

/** One Safe as Troya reads it on chain. `agent` (optional) is the agent to report on first, e.g. the viewer's Agent Wallet. */
export async function safeView(addr) {
  const safe = getAddress(addr), m = moduleAddr();
  if (!m) throw new HttpError(503, "Xenia is not deployed yet.");
  const [owners, threshold, enabled, acc, n] = await Promise.all([
    call(safe, safeI, "getOwners").then((x) => [...x[0]]), call(safe, safeI, "getThreshold").then((x) => Number(x[0])), call(safe, safeI, "isModuleEnabled", [m]).then((x) => x[0]),
    call(m, xeniaI, "accounts", [safe]), call(m, xeniaI, "assetCount", [safe]).then((x) => Number(x[0])),
  ]);
  const { listable } = await import("./cattle.mjs");
  const lst = await listable().catch(() => []);
  const r = await import("./robinhood.mjs");
  const assets = [];
  for (let i = 0; i < n; i++) {
    const a = (await call(m, xeniaI, "assetAt", [safe, i]))[0];
    const s = await call(m, xeniaI, "assets", [safe, a]);
    const native = a === ZeroAddress;
    const raw = native ? BigInt(await r.rpc("robinhood", "eth_getBalance", [safe, "latest"])) : (await call(a, erc20I, "balanceOf", [safe]))[0];
    const value = s.listed && raw > 0n ? await call(m, xeniaI, "valueUsd", [safe, a, raw]).then((x) => num18(x[0])).catch(() => null) : raw > 0n ? null : 0;
    assets.push({ address: a, symbol: native ? "ETH" : lst.find((x) => x.address.toLowerCase() === a.toLowerCase())?.symbol || a.slice(0, 8), listed: s.listed, feed: s.feed, maxAge: Number(s.maxAge),
      decimals: Number(s.tokenDecimals), balance: formatUnits(raw, Number(s.tokenDecimals)), balanceRaw: raw.toString(), valueUsd: value });
  }
  // every agent this Safe ever granted, with what it may still spend; a taken-back grant reads as zero
  const granted = [...new Set((await logs([topic("AgentSet"), pad(safe)]).catch(() => [])).map((l) => getAddress("0x" + l.topics[2].slice(26))))];
  const agents = [];
  for (const a of granted) {
    const g = await call(m, xeniaI, "agents", [safe, a]);
    if (g.dailyUsd === 0n) continue;
    const [today, total] = await call(m, xeniaI, "allowance", [safe, a]);
    agents.push({ agent: a, dailyUsd: num18(g.dailyUsd), totalUsd: num18(g.totalUsd), spentTotalUsd: num18(g.spentTotal), until: Number(g.until) * 1000, expired: Number(g.until) * 1000 < Date.now(),
      leftTodayUsd: num18(today), leftTotalUsd: num18(total) });
  }
  const { KYBER_ROUTER } = await import("./cattle.mjs");
  return { safe, owners, threshold, moduleEnabled: enabled, stopped: acc.stopped, maxSlippagePct: Number(acc.maxSlippageBps) / 100, configured: acc.configured, assets, agents,
    valueUsd: assets.reduce((s, a) => s + (a.valueUsd || 0), 0), kyberAllowed: (await call(m, xeniaI, "routers", [safe, KYBER_ROUTER]))[0], explorer: `${SCAN}/address/${safe}` };
}

/** The Safes an owner holds that ever wrote Xenia rules (the module's Configured events), checked against getOwners now. */
export async function safesOf(owner) {
  const o = getAddress(owner);
  const seen = [...new Set((await logs([topic("Configured")])).map((l) => getAddress("0x" + l.topics[1].slice(26))))];
  const mine = [];
  for (const s of seen) if (await call(s, safeI, "isOwner", [o]).then((x) => x[0]).catch(() => false)) mine.push(s);
  return mine;
}

/** A Safe transaction signed by one owner who sends it (the pre-validated signature r = owner, s = 0, v = 1). Only for a
 *  Safe whose threshold is 1; a Safe with more owners gets the inner call to propose in the Safe app instead. */
async function asSafe(safe, from, to, value, data, summary) {
  const s = getAddress(safe), f = getAddress(from);
  const [isOwner, threshold] = await Promise.all([call(s, safeI, "isOwner", [f]).then((x) => x[0]), call(s, safeI, "getThreshold").then((x) => Number(x[0]))]);
  if (!isOwner) throw new HttpError(403, "The connected wallet is not an owner of this Safe.");
  if (threshold !== 1) return { safeTx: { to, value: "0x" + BigInt(value).toString(16), data }, summary, note: `This Safe needs ${threshold} signatures: propose this transaction in the Safe app (app.safe.global) with the other owners.` };
  const sig = zeroPadValue(f, 32) + "0".repeat(64) + "01";
  return { to: s, value: "0x0", data: safeI.encodeFunctionData("execTransaction", [to, value, data, 0, 0, 0, 0, ZeroAddress, ZeroAddress, sig]), summary };
}

export async function register(r, ctx) {
  store = ctx.store;
  r.get("/api/xenia", async () => {
    const { listable, KYBER_ROUTER } = await import("./cattle.mjs");
    const m = moduleAddr();
    return { deployed: !!(m && setupAddr()), module: m, setup: setupAddr(), moduleExplorer: m ? `${SCAN}/address/${m}?tab=contract` : null,
      safe: { singleton: SAFE_L2, factory: SAFE_FACTORY, fallbackHandler: SAFE_FALLBACK, version: "1.4.1 (SafeL2)" }, router: KYBER_ROUTER, assets: await listable(),
      defaults: { dailyUsd: 100, totalUsd: 1000, days: 30, slippagePct: 1 },
      note: "Your own Safe with Xenia as a module: your Agent Wallet may only swap inside the limits your Safe writes on chain. You keep the Safe; one owner can stop every agent alone. Not audited." };
  }, { weight: 1 });

  // the transaction a page asks the owner's wallet to sign; built here so the page needs no ABI library. Nothing is sent.
  r.post("/api/xenia/build", async ({ body }) => {
    const a = body || {};
    const m = moduleAddr(), su = setupAddr();
    if (!m || !su) throw new HttpError(503, "Xenia is not deployed yet.");
    if (a.action === "create") {
      if (!isAddress(String(a.owner || ""))) throw new HttpError(400, "Connect the wallet that will own the Safe.");
      if (!isAddress(String(a.agent || ""))) throw new HttpError(400, "Your Agent Wallet's address is the agent: sign in at troya.codes/agent first.");
      if (getAddress(a.agent) === getAddress(a.owner)) throw new HttpError(400, "The agent must be your Agent Wallet, not the owner's own wallet.");
      const { listable, KYBER_ROUTER } = await import("./cattle.mjs");
      const lst = await listable();
      const picked = lst.filter((x) => x.symbol === "ETH" || (a.assets || []).includes(x.symbol));
      if (picked.length < 2) throw new HttpError(400, "Pick at least one coin beside ETH.");
      const daily = Number(a.dailyUsd), total = Number(a.totalUsd), days = Math.round(Number(a.days)), slip = Math.round(Number(a.slippagePct) * 100);
      if (!(daily >= 1 && daily <= 100_000) || !(total >= daily && total <= 10_000_000)) throw new HttpError(400, "The daily limit must be $1 to $100,000 and the total at least the daily limit.");
      if (!(days >= 1 && days <= 365)) throw new HttpError(400, "The grant lasts 1 to 365 days.");
      if (!(slip >= 10 && slip <= 1000)) throw new HttpError(400, "The price guard must be 0.1% to 10%.");
      const until = BigInt(Math.floor(Date.now() / 1000) + days * 86400);
      const rules = [slip, picked.map((x) => x.address), picked.map((x) => x.feed), picked.map((x) => x.maxAge), [KYBER_ROUTER], getAddress(a.agent), usd18(daily), usd18(total), until];
      const init = safeI.encodeFunctionData("setup", [[getAddress(a.owner)], 1, su, setupI.encodeFunctionData("enable", [m, rules]), SAFE_FALLBACK, ZeroAddress, 0, ZeroAddress]);
      return { to: SAFE_FACTORY, value: "0x0", data: factoryI.encodeFunctionData("createProxyWithNonce", [SAFE_L2, init, BigInt(Date.now())]),
        summary: `A new Safe owned by ${a.owner.slice(0, 8)}… with Xenia: your Agent Wallet may swap ${picked.map((x) => x.symbol).join(", ")} up to $${daily.toLocaleString("en-US")} a day and $${total.toLocaleString("en-US")} in all for ${days} days, price guard ${slip / 100}%` };
    }
    if (!isAddress(String(a.safe || ""))) throw new HttpError(400, "Which Safe?");
    const safe = getAddress(a.safe);
    if (a.action === "stop") return { to: m, value: "0x0", data: xeniaI.encodeFunctionData("stop", [safe]), summary: "Stop every agent of this Safe now" };
    if (!isAddress(String(a.from || ""))) throw new HttpError(400, "Connect an owner's wallet.");
    if (a.action === "resume") return asSafe(safe, a.from, m, 0n, xeniaI.encodeFunctionData("resume"), "Let the agents trade again");
    if (a.action === "agent") {
      if (!isAddress(String(a.agent || ""))) throw new HttpError(400, "Which agent?");
      if (a.revoke) return asSafe(safe, a.from, m, 0n, xeniaI.encodeFunctionData("setAgent", [getAddress(a.agent), 0, 0, 0]), "Take the agent's grant back");
      const daily = Number(a.dailyUsd), total = Number(a.totalUsd), days = Math.round(Number(a.days));
      if (!(daily >= 1 && daily <= 100_000) || !(total >= daily) || !(days >= 1 && days <= 365)) throw new HttpError(400, "A daily limit of $1 to $100,000, a total at least that, for 1 to 365 days.");
      return asSafe(safe, a.from, m, 0n, xeniaI.encodeFunctionData("setAgent", [getAddress(a.agent), usd18(daily), usd18(total), BigInt(Math.floor(Date.now() / 1000) + days * 86400)]),
        `A new grant: $${daily.toLocaleString("en-US")} a day, $${total.toLocaleString("en-US")} in all, ${days} days`);
    }
    if (a.action === "withdraw") {
      if (!isAddress(String(a.asset ?? "")) || !isAddress(String(a.to || ""))) throw new HttpError(400, "Send the coin and the address to send it to.");
      const amount = BigInt(String(a.amount || "0"));
      if (amount <= 0n) throw new HttpError(400, "Nothing to withdraw.");
      const asset = getAddress(a.asset), to = getAddress(a.to);
      return asset === ZeroAddress ? asSafe(safe, a.from, to, amount, "0x", "Withdraw ETH from the Safe")
        : asSafe(safe, a.from, asset, 0n, erc20I.encodeFunctionData("transfer", [to, amount]), "Withdraw a coin from the Safe");
    }
    throw new HttpError(400, "Unknown action.");
  }, { weight: 1, perMin: 30 });

  r.get("/api/xenia/owner/:owner", async ({ params }) => {
    if (!isAddress(String(params.owner || ""))) throw new HttpError(400, "Send a wallet address.");
    if (!moduleAddr()) return { owner: getAddress(params.owner.toLowerCase()), deployed: false, safes: [] };
    const list = await safesOf(params.owner.toLowerCase());
    const safes = [];
    for (const s of list.slice(-5)) safes.push(await safeView(s).catch((e) => ({ safe: s, error: e.message })));
    return { owner: getAddress(params.owner.toLowerCase()), deployed: true, safes };
  }, { weight: 2, perMin: 30 });

  r.get("/api/xenia/safe/:safe", async ({ params }) => {
    if (!isAddress(String(params.safe || ""))) throw new HttpError(400, "Send a Safe address.");
    return safeView(params.safe.toLowerCase());
  }, { weight: 2, perMin: 30 });
}
