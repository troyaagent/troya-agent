// The pocket wallet (owner, 30 Nov 2026): a wallet of its own for the parts of the creator fee that wait before they are used,
// the liquidity set aside until it reaches 0.004 ETH, the 2x staker bonuses owed and a burn carried to the next hour, so a
// withdrawal from the creator wallet can never take them. Made on the server and kept encrypted (AES-256-GCM with its own
// key file, mode 0600), like the gas sponsor. Only its address leaves this file.
// What it may sign is fixed here: the buyback-and-burn, the locked-liquidity add, staker bonus payments, its own gas, and a
// return to the creator wallet. Anything else is refused before a key is touched.
//   GET /api/pocket      its address and balance (public: anyone can watch it on Blockscout)
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { Wallet, JsonRpcProvider, getAddress, formatEther } from "ethers";

const RPC = process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com";
export const CREATOR = "0x57b09Fe6dab0a7D3776E56e6388c773d6c4D09E4";
export const USES = ["burn", "liquidity", "bonus", "gas", "return"];
let dir = null, provider = null;

async function masterKey() {
  const f = join(dir, "pocket.key");
  try { const k = await readFile(f); if (k.length === 32) return k; } catch {}
  const k = randomBytes(32); await writeFile(f, k, { mode: 0o600 }); return k;
}
async function load(create) {
  const f = join(dir, "pocket-wallet.json");
  try {
    const j = JSON.parse(await readFile(f, "utf8"));
    const d = createDecipheriv("aes-256-gcm", await masterKey(), Buffer.from(j.iv, "hex")); d.setAuthTag(Buffer.from(j.tag, "hex"));
    return new Wallet(Buffer.concat([d.update(Buffer.from(j.ct, "hex")), d.final()]).toString("utf8"), provider);
  } catch (e) {
    if (!create) return null;
    const w = Wallet.createRandom();
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", await masterKey(), iv);
    const ct = Buffer.concat([c.update(w.privateKey, "utf8"), c.final()]);
    await writeFile(f, JSON.stringify({ iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("hex"), address: w.address, at: Date.now() }), { mode: 0o600 });
    return w.connect(provider);
  }
}
/** The pocket's address (made on first start), never its key. */
export async function pocketAddress() {
  if (!dir) return null;
  try { return getAddress(JSON.parse(await readFile(join(dir, "pocket-wallet.json"), "utf8")).address); } catch { return (await load(true))?.address || null; }
}
/** The pocket's signer, for one of the fixed uses only. */
export async function pocketSigner(use) {
  if (!USES.includes(use)) throw new Error(`The pocket wallet refuses to sign for "${use}".`);
  return load(false);
}
export async function pocketBalanceWei() {
  const a = await pocketAddress();
  return a ? BigInt(await provider.getBalance(a)) : 0n;
}

export async function register(r, ctx) {
  dir = ctx.dataDir;
  provider = new JsonRpcProvider(RPC, 4663, { staticNetwork: true });
  await pocketAddress().catch((e) => console.warn("[pocket]", e.message));
  r.get("/api/pocket", async () => {
    const a = await pocketAddress();
    const bal = a ? await pocketBalanceWei().catch(() => null) : null;
    return { address: a, balanceEth: bal != null ? Number(formatEther(bal)) : null, uses: USES, returnsTo: CREATOR, explorer: a ? `https://robinhoodchain.blockscout.com/address/${a}` : null,
      note: "Holds the creator-fee parts that wait before they are used: liquidity set aside, staker bonuses owed, a burn carried to the next hour. It can only burn, add locked liquidity, pay staker bonuses, pay its own gas, or return to the creator wallet." };
  }, { weight: 1 });
}
