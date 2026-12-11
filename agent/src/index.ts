import { MARKET_KEYS, MarketKey } from "@ko-rema/shared";
import { loadConfig } from "./config/env.js";
import { AttackCostService } from "./adapters/attackCost.js";
import { ExchangeBookAdapter } from "./adapters/exchangeBook.js";
import { JupiterQuoteAdapter } from "./adapters/jupiter.js";
import { MarketDataService, REFERENCE_COLLATERAL } from "./adapters/marketData.js";
import { OracleAdapter } from "./adapters/oracle.js";
import { KoRemaPolicy } from "./adapters/policy.js";
import { StrategyAgent } from "./adapters/strategyAgent.js";
import { createApiServer } from "./api/server.js";
import { DefenseLoop } from "./loops/defense.js";
import { UnderwritingLoop } from "./loops/underwrite.js";
import { computeExitQuote } from "./math/valuation.js";
import { ScenarioLab } from "./scenarios/scenarioLab.js";
import { KoRemaAccounts } from "./solana/accounts.js";
import { Chain } from "./solana/chain.js";

async function main() {
  const config = loadConfig();
  const chain = new Chain(config);
  const accounts = new KoRemaAccounts(config, chain);

  const jupiter = new JupiterQuoteAdapter(config.jupiterQuoteApi);
  const books = new ExchangeBookAdapter();
  const oracle = new OracleAdapter(config.mainnetRpcUrl, accounts);
  const attackCost = new AttackCostService(jupiter);
  const strategyAgent = new StrategyAgent(config);
  const marketData = new MarketDataService(config, jupiter, books, oracle, accounts, attackCost);

  const underwriteLoop = new UnderwritingLoop(config, marketData, chain, accounts, strategyAgent);
  const defenseLoop = new DefenseLoop(config, marketData, chain, accounts, strategyAgent);
  defenseLoop.start();

  // The agent's rulebook lives in the program's Policy account, which its own key cannot write.
  // Re-read every minute: the admin changes a value and the agent's limits change, no redeploy.
  let currentPolicy: KoRemaPolicy | null = null;
  const applyPolicy = async () => {
    if (!accounts.isReadable()) return;
    const p = await accounts.readPolicy();
    currentPolicy = p;
    config.risk.maxDivergenceBps = p.maxDivergenceBps;
    config.risk.maxSlippageBps = p.maxSlippageBps;
    config.risk.baseLtvBps = p.baseLtvBps;
    config.risk.minLtvBps = p.minLtvBps;
    config.risk.minOpeningHealth = p.minOpeningHealth;
    config.risk.attackCostSafetyFactor = p.attackCostSafetyFactor;
    for (const m of Object.values(config.markets)) m.hardCapUsdc = p.perLoanCapUsdc;
    defenseLoop.setPolicyOverrides({
      maxHoldMinutes: p.maxHoldMinutes,
      holdMinCexHealth: p.holdMinCexHealth,
      maxDivergenceBps: p.maxDivergenceBps,
    });
  };
  await applyPolicy().catch((err) => console.error("[colending] rulebook read failed, using defaults:", err));
  setInterval(() => applyPolicy().catch((err) => console.error("[colending] rulebook refresh failed:", err)), 60_000);

  const scenarioLab = new ScenarioLab(config, marketData, strategyAgent, chain, () => defenseLoop.holdPolicy());

  // Warm the market caches (quotes, attack cost) so the first visitor does not wait.
  void (async () => {
    for (const k of MARKET_KEYS) {
      await marketData.loadMarketState(k).catch((err) => console.error(`[colending] warmup ${k} failed:`, err));
    }
  })();

  // "What is this really worth / is this price real?" Same evidence the lab uses, no model call.
  const assess = async (market: MarketKey, collateral?: number) => {
    const size = collateral ?? REFERENCE_COLLATERAL[market];
    const st = await marketData.loadMarketState(market, [size]);
    const exitQuote = computeExitQuote(st.quoteV2AtSize, st.v3Bids, size, st.v2RouteDescription);
    const spotDivergenceBps = st.snapshot.spotDivergenceBps;
    return {
      market,
      collateralAmount: size,
      oraclePriceUsd: st.oraclePriceUsd,
      oracleSource: st.oracleSource,
      exitQuote,
      spotDivergenceBps,
      manipulationFlagged: spotDivergenceBps > config.risk.maxDivergenceBps || st.oracleReplayActive,
      attackCostUsd: st.attackCost?.totalCostUsd,
      attackTargetRisePct: st.attackCost?.targetRisePct,
      marketStatus: st.snapshot.status,
    };
  };

  const app = createApiServer({
    config,
    chain,
    accounts,
    marketData,
    strategyAgent,
    underwriteLoop,
    defenseLoop,
    scenarioLab,
    getPolicy: () => currentPolicy,
    assess,
  });

  app.listen(config.apiPort, () => {
    console.log(
      `[colending] agent ${chain.agentPublicKey()?.toBase58() ?? "(read only)"} listening on http://localhost:${config.apiPort} (${config.cluster}, program ${config.programId})`
    );
  });
}

main().catch((err) => {
  console.error("[colending] Fatal startup error:", err);
  process.exit(1);
});
