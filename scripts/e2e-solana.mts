/**
 * End to end on localnet or devnet, through the agent's own code (in process, same modules as the server):
 *   1. a fresh borrower wallet gets test SOL from the faucet
 *   2. asks for a loan; the agent sizes it (AI inside the fixed rules) and co-signs; the borrower signs and sends
 *   3. defense drill: Jupiter quotes scaled down so the loan enters the warning band; the agent decides and
 *      sells part of the collateral early (partial_unwind), every step with its decision memo first
 *   4. the borrower repays; the agent updates the credit tier from the counts the program wrote
 *   5. Bonzo-style replay on the long-tail market: fake feed price, $500 asked against about $3 of ORCA;
 *      the agent refuses and pauses the market
 * Writes deployments/<cluster>-e2e.json with every signature.
 *
 *   npx tsx scripts/e2e-solana.mts --cluster localnet [--pool-factor 0.88] [--force-action PARTIAL_UNWIND]
 */
import * as fs from "fs";
import * as path from "path";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getAccount } from "@solana/spl-token";
import { fileURLToPath } from "url";
import { MarketKey, solscanUrl } from "@ko-rema/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const cluster = arg("cluster") ?? "localnet";
process.env.SOLANA_CLUSTER = cluster;
process.env.SOLANA_AGENT_KEYPAIR ||= path.join(ROOT, "keys", cluster, "agent.json");
process.env.SOLANA_DEMO_KEYPAIR ||= path.join(ROOT, "keys", cluster, "demo.json");
process.env.DECISIONS_DIR ||= path.join(ROOT, "agent/data/decisions");

const { loadConfig } = await import("../agent/src/config/env.js");
const { Chain } = await import("../agent/src/solana/chain.js");
const { KoRemaAccounts } = await import("../agent/src/solana/accounts.js");
const { JupiterQuoteAdapter } = await import("../agent/src/adapters/jupiter.js");
const { ExchangeBookAdapter } = await import("../agent/src/adapters/exchangeBook.js");
const { OracleAdapter } = await import("../agent/src/adapters/oracle.js");
const { AttackCostService } = await import("../agent/src/adapters/attackCost.js");
const { StrategyAgent } = await import("../agent/src/adapters/strategyAgent.js");
const { MarketDataService } = await import("../agent/src/adapters/marketData.js");
const { UnderwritingLoop } = await import("../agent/src/loops/underwrite.js");
const { DefenseLoop } = await import("../agent/src/loops/defense.js");
const { DemoActions } = await import("../agent/src/api/demoActions.js");

const config = loadConfig();
const chain = new Chain(config);
const accounts = new KoRemaAccounts(config, chain);
const jupiter = new JupiterQuoteAdapter(config.jupiterQuoteApi);
const oracle = new OracleAdapter(config.mainnetRpcUrl, accounts);
const strategy = new StrategyAgent(config);
const marketData = new MarketDataService(config, jupiter, new ExchangeBookAdapter(), oracle, accounts, new AttackCostService(jupiter));
const underwrite = new UnderwritingLoop(config, marketData, chain, accounts, strategy);
const defense = new DefenseLoop(config, marketData, chain, accounts, strategy);
const demo = new DemoActions(config, chain, accounts, underwrite);

// The rulebook on chain, applied as the server does.
const policy = await accounts.readPolicy();
Object.assign(config.risk, {
  maxDivergenceBps: policy.maxDivergenceBps,
  maxSlippageBps: policy.maxSlippageBps,
  baseLtvBps: policy.baseLtvBps,
  minLtvBps: policy.minLtvBps,
  minOpeningHealth: policy.minOpeningHealth,
  attackCostSafetyFactor: policy.attackCostSafetyFactor,
});
defense.setPolicyOverrides({ maxHoldMinutes: policy.maxHoldMinutes, holdMinCexHealth: policy.holdMinCexHealth, maxDivergenceBps: policy.maxDivergenceBps });

const link = (sig: string) => solscanUrl("tx", sig, cluster);
const log = (...a: unknown[]) => console.log("[e2e]", ...a);
const proof: Record<string, unknown> = { cluster, programId: config.programId, agent: chain.agentPublicKey()?.toBase58(), model: strategy.isConfigured() ? config.llmProvider : "rules-only", ranAt: new Date().toISOString() };

const market: MarketKey = (arg("market") as MarketKey) ?? "sol";
const def = config.markets[market];
const borrower = Keypair.generate();
log(`borrower ${borrower.publicKey.toBase58()}, market ${def.symbol}, decisions by ${proof.model}`);

// 1. Faucet.
if (cluster === "localnet") {
  await chain.connection.confirmTransaction(await chain.connection.requestAirdrop(borrower.publicKey, LAMPORTS_PER_SOL), "confirmed");
}
const faucet = await demo.faucet(borrower.publicKey.toBase58(), market);
log(`faucet: ${faucet.amount} test ${faucet.symbol} ${link(faucet.signature)}`);
proof.faucet = faucet.signature;

// 2. Borrow.
const collateral = Number(arg("collateral") ?? 10);
const ask = Number(arg("usdc") ?? 450);
const answer = await underwrite.processLoanRequest({ marketKey: market, collateralAmount: collateral, requestedUsdc: ask, borrower: borrower.publicKey.toBase58() });
log(`agent: ${answer.outcome} ${answer.decision.approvedUsdc} of ${ask} USDC against ${collateral} ${def.symbol} (${answer.decision.reasonCode}); exit $${answer.decision.exitQuote.bestExitUsdc.toFixed(2)} vs oracle $${answer.decision.oracleValueUsdc.toFixed(2)}; memo ${answer.memoIsCompact ? "compact+sha256" : "full"}`);
if (answer.outcome !== "approved" || !answer.transaction) throw new Error("The agent did not approve the test loan.");
const tx = Transaction.from(Buffer.from(answer.transaction, "base64"));
tx.partialSign(borrower);
const borrowSig = await chain.connection.sendRawTransaction(tx.serialize());
await chain.connection.confirmTransaction(borrowSig, "confirmed");
const loanAccount = chain.pda.loan(new PublicKey(def.account), borrower.publicKey);
let loans = await accounts.fetchAllLoans(borrower.publicKey.toBase58());
let loan = loans.find((l) => l.account === loanAccount.toBase58())!;
log(`borrow: loan #${loan.loanId} ${loan.principalUsdc} USDC, health ${loan.healthBps / 10_000} ${link(borrowSig)}`);
proof.market = def.symbol;
proof.borrower = borrower.publicKey.toBase58();
proof.borrow = {
  signature: borrowSig,
  loanId: loan.loanId,
  approvedUsdc: loan.principalUsdc,
  requestedUsdc: ask,
  collateral,
  exitValueUsdc: answer.decision.exitQuote.bestExitUsdc,
  oracleValueUsdc: answer.decision.oracleValueUsdc,
  reasoning: answer.decision.explanation,
};

// 3. Defense drill -> partial unwind.
const poolFactor = Number(arg("pool-factor") ?? 0.88);
const force = arg("force-action") as "PARTIAL_UNWIND" | "CHUNKED_LIQUIDATION" | "HOLD" | undefined;
const drill = await defense.drillLoan(loan, poolFactor, force);
log(`drill x${poolFactor}: health ${drill.health.toFixed(3)} -> ${drill.decision.action} (${drill.decision.modelUsed}) ${link(drill.decisionSignature)}`);
for (const s of drill.sale?.signatures ?? []) log(`  sale ${link(s)}`);
loans = await accounts.fetchAllLoans(borrower.publicKey.toBase58());
loan = loans.find((l) => l.account === loanAccount.toBase58())!;
log(`after: ${loan.status}, ${loan.collateralAmount} ${def.symbol} left, debt ${loan.totalDebtUsdc} USDC`);
proof.defense = { poolFactor, forced: Boolean(force), action: drill.decision.action, model: drill.decision.modelUsed, reasoning: drill.decision.reasoning, decision: drill.decisionSignature, sales: drill.sale?.signatures ?? [], collateralSold: drill.sale?.collateralSold ?? 0 };

// 4. Repay.
if (loan.status === "ACTIVE") {
  const usdcMint = new PublicKey(config.usdcMint);
  const collateralMint = new PublicKey(def.mint);
  const borrowerUsdc = getAssociatedTokenAddressSync(usdcMint, borrower.publicKey);
  const have = Number((await getAccount(chain.connection, borrowerUsdc)).amount) / 1e6;
  if (have < loan.totalDebtUsdc + 0.01) {
    // The drill sold collateral, so the borrower is short only the interest; top up from the pool's test USDC.
    const { createMintToInstruction } = await import("@solana/spl-token");
    const top = new Transaction().add(createMintToInstruction(usdcMint, borrowerUsdc, chain.demo!.publicKey, BigInt(Math.ceil((loan.totalDebtUsdc + 1 - have) * 1e6))));
    await chain.connection.confirmTransaction(await chain.connection.sendTransaction(top, [chain.demo!]), "confirmed");
  }
  const repaySig = await chain.program.methods
    .repay()
    .accountsPartial({
      borrower: borrower.publicKey,
      config: chain.pda.config(),
      market: new PublicKey(def.account),
      loan: loanAccount,
      credit: chain.pda.credit(borrower.publicKey),
      collateralMint,
      usdcMint,
      collateralVault: chain.pda.collateralVault(new PublicKey(def.account)),
      usdcVault: chain.pda.usdcVault(),
      borrowerCollateral: getAssociatedTokenAddressSync(collateralMint, borrower.publicKey),
      borrowerUsdc,
    })
    .signers([borrower])
    .rpc();
  log(`repay ${link(repaySig)}`);
  proof.repay = repaySig;
  const tier = await accounts.refreshCreditTier(borrower.publicKey.toBase58(), loan.loanId);
  const credit = await accounts.readBorrowerCredit(borrower.publicKey.toBase58());
  log(`credit: ${credit.tier}, ${credit.loansRepaid} repaid ${tier ? link(tier.signature) : "(unchanged)"}`);
  proof.credit = { account: credit.account, tier: credit.tier, loansRepaid: credit.loansRepaid, update: tier?.signature ?? null };
}

// 5. Bonzo replay.
if (!process.argv.includes("--skip-replay")) {
  const track = await demo.replayAttack();
  log(`replay: fake ${track.market} price written ${link(track.spikeSignature)}; ${track.collateral} ${track.market} offered for $${track.requestedUsdc}`);
  const deadline = Date.now() + 180_000;
  while (track.stage === "waiting" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2000));
  const paused = await accounts.fetchMarketPaused(Object.keys(config.markets).find((k) => config.markets[k as MarketKey].longTail) as MarketKey);
  log(`replay: ${track.stage} / ${track.outcome}, approved ${track.decision?.approvedUsdc ?? 0}, market paused on chain: ${paused} ${track.decisionSignature ? link(track.decisionSignature) : ""}`);
  proof.replay = { spike: track.spikeSignature, outcome: track.outcome, approvedUsdc: track.decision?.approvedUsdc ?? 0, reasonCode: track.decision?.reasonCode, decision: track.decisionSignature, marketPausedOnChain: paused };
}

const out = path.join(ROOT, "deployments", `${cluster}-e2e.json`);
fs.writeFileSync(out, JSON.stringify(proof, null, 2) + "\n");
log(`wrote ${out}`);
if (cluster === "devnet") {
  // The landing page shows this run as its proof.
  const deploymentFile = path.join(ROOT, "deployments", "devnet.json");
  const deployment = JSON.parse(fs.readFileSync(deploymentFile, "utf8"));
  fs.writeFileSync(deploymentFile, JSON.stringify({ ...deployment, demoBorrower: borrower.publicKey.toBase58() }, null, 2) + "\n");
  const webProof = path.join(ROOT, "web/src/lib/e2e-proof.json");
  fs.writeFileSync(webProof, JSON.stringify(proof, null, 2) + "\n");
  log(`wrote ${webProof}`);
}
process.exit(0);
