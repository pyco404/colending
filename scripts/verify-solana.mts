/**
 * Keyless check of a Ko-Rema deployment, from public data only (no keypair, no API key):
 *   1. the program's Config account on Solana names the agent's key; /agent must say the same
 *   2. the rulebook (Policy account) and each market (Market account), read from chain
 *   3. a live quote from the agent, checked against a Jupiter quote fetched here directly
 *   4. the agent's latest decision memos, read straight from the RPC
 *
 *   npm run verify                       (devnet, the deployed agent)
 *   npm run verify -- --cluster localnet --api http://localhost:4000
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { BN, Program } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { defaultRpcUrl, KO_REMA_IDL, KoRema, MARKET_KEYS, pdas, SOLANA_MARKETS, solscanUrl } from "@ko-rema/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const cluster = (arg("cluster") ?? process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "localnet";
const deploymentFile = path.join(ROOT, "deployments", `${cluster}.json`);
if (!fs.existsSync(deploymentFile)) {
  console.error(`No deployment for ${cluster} (${deploymentFile}). Deploy first, or pass --cluster localnet.`);
  process.exit(1);
}
const deployment = JSON.parse(fs.readFileSync(deploymentFile, "utf8"));
const API = (arg("api") ?? process.env.AGENT_API_URL ?? deployment.publicUrl ?? "https://ko-rema-agent.onrender.com").replace(/\/$/, "");
const RPC = arg("rpc") ?? process.env.SOLANA_RPC_URL ?? defaultRpcUrl(cluster);

const connection = new Connection(RPC, "confirmed");
const programId = new PublicKey(deployment.programId);
const program = new Program<KoRema>({ ...KO_REMA_IDL, address: programId.toBase58() } as KoRema, { connection } as never);
const pda = pdas(programId);
const num = (v: BN | number) => (typeof v === "number" ? v : Number(v.toString()));
const ok = (b: boolean) => (b ? "OK  " : "FAIL");
let failures = 0;
const check = (pass: boolean, line: string) => {
  if (!pass) failures++;
  console.log(`  ${ok(pass)} ${line}`);
};

console.log(`Ko-Rema on Solana ${cluster}`);
console.log(`  program ${programId.toBase58()}  ${solscanUrl("account", programId.toBase58(), cluster)}`);
console.log(`  rpc     ${RPC}`);
console.log(`  agent   ${API}\n`);

// 1. Identity both ways.
console.log("1. Who the agent is");
const config = await program.account.config.fetch(pda.config());
const card = await fetch(`${API}/agent`).then((r) => r.json()).catch(() => null);
console.log(`  Config account names agent ${config.agent.toBase58()}`);
check(Boolean(card?.agent), `/agent answers (${card?.agent ?? "unreachable"})`);
check(card?.agent === config.agent.toBase58(), "the key /agent gives is the key the program trusts");
check(config.agent.toBase58() !== config.admin.toBase58(), "the agent is not the admin");
console.log(`  loans opened ${num(config.nextLoanId) - 1}, lent now ${(num(config.totalLentUsdc) / 1e6).toFixed(2)} USDC, pool ${(num(config.availableLiquidity) / 1e6).toFixed(2)} USDC\n`);

// 2. Rulebook and markets.
console.log("2. The rulebook and markets, from chain");
const policy = await program.account.policy.fetch(pda.policy());
check(policy.authority.toBase58() !== config.agent.toBase58(), `rulebook authority ${policy.authority.toBase58()} is not the agent`);
console.log(
  `  pause above ${policy.maxDivergenceBps / 100}% oracle/exit gap, LTV ${policy.minLtvBps / 100}-${policy.baseLtvBps / 100}%, opening health ${policy.minOpeningHealthBps / 10_000}, ` +
    `slippage ${policy.maxSlippageBps / 100}%, exposure under ${policy.attackCostSafetyBps / 100}% of attack cost, per loan ${num(policy.perLoanCapUsdc) / 1e6} USDC`
);
for (const key of MARKET_KEYS) {
  const m = deployment.markets?.[key];
  if (!m) continue;
  const acc = await program.account.market.fetch(new PublicKey(m.market));
  console.log(
    `  ${SOLANA_MARKETS[key].symbol.padEnd(7)} ${acc.status === 1 ? "PAUSED" : "active"}  exposure ${(num(acc.exposureUsdc) / 1e6).toFixed(2)} / cap ${
      num(acc.exposureCapUsdc) > 0 ? (num(acc.exposureCapUsdc) / 1e6).toFixed(0) : "not set"
    } USDC  ${solscanUrl("account", m.market, cluster)}`
  );
}
console.log();

// 3. A live quote, checked against Jupiter directly.
console.log("3. A live quote");
const ask = { marketKey: "sol", collateralAmount: 10, requestedUsdc: 300 };
const quote = await fetch(`${API}/api/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ask) })
  .then((r) => r.json())
  .catch(() => null);
const d = quote?.decision;
check(Boolean(d), `agent answered: ${d ? `${d.action} ${d.approvedUsdc} USDC (${d.reasonCode})` : "no answer"}`);
if (d) {
  const jup = await fetch(
    `https://lite-api.jup.ag/swap/v1/quote?inputMint=${SOLANA_MARKETS.sol.mainnetMint}&outputMint=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&amount=${10 * 1e9}&slippageBps=50`
  )
    .then((r) => r.json())
    .catch(() => null);
  const direct = jup?.outAmount ? Number(jup.outAmount) / 1e6 : null;
  console.log(`  agent: 10 SOL sells for $${d.exitQuote.bestExitUsdc.toFixed(2)}, oracle says $${d.oracleValueUsdc.toFixed(2)}`);
  if (direct) {
    const gap = Math.abs(direct - d.exitQuote.bestExitUsdc) / direct;
    check(gap < 0.02, `Jupiter asked from here: $${direct.toFixed(2)} (${(gap * 100).toFixed(2)}% apart)`);
  } else {
    console.log("  (Jupiter not reachable from here; skipped the cross-check)");
  }
  check(d.approvedUsdc <= ask.requestedUsdc, "the agent never offers more than asked");
}
console.log();

// 4. Decision memos, straight from the RPC.
console.log("4. The agent's latest decisions (SPL Memo, read from the RPC)");
const sigs = await connection.getSignaturesForAddress(config.agent, { limit: 8 });
let shown = 0;
for (const s of sigs) {
  const text = s.memo?.replace(/^\[\d+\]\s*/, "");
  if (!text) continue;
  let type = "?";
  try {
    const rec = JSON.parse(text);
    type = rec.eventType ?? rec.t ?? "?";
  } catch {
    /* not ours */
  }
  console.log(`  ${new Date((s.blockTime ?? 0) * 1000).toISOString()}  ${String(type).padEnd(24)} ${solscanUrl("tx", s.signature, cluster)}`);
  shown++;
}
if (shown === 0) console.log("  (no memos in the RPC's recent history)");

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
