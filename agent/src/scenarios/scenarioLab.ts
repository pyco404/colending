import { MarketKey, ValuationDecision } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { DecisionLogger } from "../solana/decisionLogger.js";
import { LiveMarketState, MarketDataService } from "../adapters/marketData.js";
import { buildUnderwriteFacts, checkedReasoning, DefenseDecision, StrategyAgent } from "../adapters/strategyAgent.js";
import { assessDefense, HoldPolicy } from "../loops/defenseContext.js";
import { computeExitQuote, evaluateLoanRequest } from "../math/valuation.js";

export type ScenarioKind = "oracle_pump" | "pool_pump" | "full_fake" | "pool_dump" | "jitosol_depeg" | "real_crash";

export const SCENARIOS: Record<
  ScenarioKind,
  { title: string; story: string; market: MarketKey; poolFactor: number; cexFactor: number; mode: "borrow" | "defend" }
> = {
  oracle_pump: {
    title: "Fake oracle price (the Bonzo attack)",
    story: "The on-chain price feed is pushed to an absurd ORCA price. Pools and exchanges are untouched. The attacker offers 3 ORCA (about $3) and asks for $500.",
    market: "orca",
    poolFactor: 1,
    cexFactor: 1_000_000,
    mode: "borrow",
  },
  pool_pump: {
    title: "Pumped Solana pools",
    story: "Someone buys ORCA hard on the Solana pools so the price Jupiter sells at jumps 70%. The exchanges do not move. They offer 2,000 ORCA and ask for $500.",
    market: "orca",
    poolFactor: 1.7,
    cexFactor: 1,
    mode: "borrow",
  },
  full_fake: {
    title: "Everything faked at once",
    story: "A funded attacker pushes ORCA up 60% on the Solana pools AND on Gate and MEXC, so every price agrees. Other borrowers have already used most of what ORCA can safely carry. They offer 6,000 ORCA and ask for $500.",
    market: "orca",
    poolFactor: 1.6,
    cexFactor: 1.6,
    mode: "borrow",
  },
  pool_dump: {
    title: "Dumped pool to force liquidations",
    story: "Someone sells ORCA hard on the Solana pools so the price Jupiter sells at drops 45%, hoping the lender liquidates into the crash and they buy the collateral cheap. The exchanges do not move. A borrower holds 2,000 ORCA against a loan opened at the limit.",
    market: "orca",
    poolFactor: 0.55,
    cexFactor: 1,
    mode: "defend",
  },
  jitosol_depeg: {
    title: "jitoSOL trades below what it redeems for",
    story: "jitoSOL slips 28% under its Jito stake pool redemption value on the Solana pools while SOL itself does not move. A borrower holds 5 jitoSOL against a loan opened at the limit.",
    market: "jitosol",
    poolFactor: 0.72,
    cexFactor: 1,
    mode: "defend",
  },
  real_crash: {
    title: "Real market crash",
    story: "ORCA falls 40% everywhere: the Solana pools, Gate and MEXC together. A borrower holds 2,000 ORCA against a loan opened at the limit.",
    market: "orca",
    poolFactor: 0.6,
    cexFactor: 0.6,
    mode: "defend",
  },
};

export interface ScenarioResult {
  kind: ScenarioKind;
  title: string;
  story: string;
  simulated: true;
  evidence: string[];
  naive: { action: string; outcome: string };
  koRema: {
    action: string;
    amountUsdc?: number;
    sellTokens?: number;
    chunks?: number;
    reasoning: string;
    model: string;
    guardrailNote?: string;
    /** Who settled the outcome: the model's own choice, a rule the model agreed with, or a rule that overruled it. */
    decidedBy?: "ai" | "rule_agreed" | "rule_overruled";
    reasonCode?: string;
    verdict?: string;
  };
  /** Signature of the memo transaction that logged this simulation. */
  decisionSignature?: string;
  ranAt: string;
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const px = (n: number) => `$${n < 1 ? n.toPrecision(4) : n.toFixed(4)}`;

/** Same live market, with the pool and/or exchange prices moved as the scenario describes. */
export function perturb(state: LiveMarketState, poolFactor: number, cexFactor: number, replay: boolean): LiveMarketState {
  return {
    ...state,
    paused: false,
    oraclePriceUsd: state.oraclePriceUsd * cexFactor,
    oracleSource: cexFactor === 1 ? state.oracleSource : `${state.oracleSource} (scenario: x${cexFactor})`,
    oracleReplayActive: replay,
    quoteV2AtSize: (s: number) => state.quoteV2AtSize(s) * poolFactor,
    v3Bids: state.v3Bids.map((b) => ({ ...b, priceUsd: b.priceUsd * poolFactor })),
    quoteSamples: state.quoteSamples.map((q) => ({ ...q, usdcOut: q.usdcOut * poolFactor })),
  };
}

/**
 * Scenario lab: runs the agent's real decision code and the real model on today's live market with
 * one thing changed (a faked oracle, a pumped pool, a dumped pool, a real crash), and shows what a
 * naive lender would have done next to it. Nothing here touches a loan; each run is logged as a
 * decision memo marked as a simulation.
 */
export class ScenarioLab {
  private readonly lastRun = new Map<ScenarioKind, { at: number; result: ScenarioResult }>();

  constructor(
    private readonly config: AgentConfig,
    private readonly marketData: MarketDataService,
    private readonly strategyAgent: StrategyAgent,
    private readonly log: DecisionLogger,
    private readonly holdPolicy: () => HoldPolicy
  ) {}

  async run(kind: ScenarioKind): Promise<ScenarioResult> {
    const cached = this.lastRun.get(kind);
    if (cached && Date.now() - cached.at < 60_000) return cached.result;

    const sc = SCENARIOS[kind];
    // Always start from clean prices, even if a live attack replay is running on ORCA right now.
    const live = await this.marketData.loadMarketState(sc.market, [], { cleanOracle: true });
    const def = live.def;
    const ltvCeiling = this.marketData.ltvCeilingBps(sc.market);
    const result =
      sc.mode === "borrow"
        ? await this.runBorrow(kind, live, ltvCeiling)
        : await this.runDefend(kind, live, ltvCeiling);

    if (this.log.isWritable()) {
      try {
        const msg = await this.log.publish({
          protocol: "ko-rema",
          version: "1.0",
          eventType: "SCENARIO_RUN",
          market: def.symbol,
          account: def.account,
          timestamp: result.ranAt,
          payload: { scenario: kind, simulated: true, action: result.koRema.action, model: result.koRema.model, naive: result.naive.action },
          rationale: `Simulation "${sc.title}": Colending ${result.koRema.action}. ${result.koRema.reasoning}`.slice(0, 900),
        });
        result.decisionSignature = msg.signature;
      } catch (err) {
        console.error("[colending/scenario] decision memo failed:", err);
      }
    }
    this.lastRun.set(kind, { at: Date.now(), result });
    return result;
  }

  private async runBorrow(kind: ScenarioKind, live: LiveMarketState, ltvCeilingBps: number): Promise<ScenarioResult> {
    const sc = SCENARIOS[kind];
    const st = perturb(live, sc.poolFactor, sc.cexFactor, kind === "oracle_pump");
    const collateral = kind === "oracle_pump" ? 3 : kind === "pool_pump" ? 2_000 : 6_000;
    const requested = 500;
    const attackCost = live.attackCost?.totalCostUsd;
    // Full fake: the market is already lent up to $200 under the attack cost cap, measured live,
    // so the cap is what decides the answer whatever ORCA costs to fake today.
    const capUsdc = attackCost ? attackCost * (this.config.risk.attackCostSafetyFactor ?? 0.5) : 0;
    const openDebt = kind === "full_fake" ? (capUsdc > 0 ? Math.max(0, Math.round(capUsdc - 200)) : 3_500) : 0;

    const det: ValuationDecision = evaluateLoanRequest({
      marketKey: sc.market,
      collateralSymbol: st.def.symbol,
      collateralAmount: collateral,
      requestedUsdc: requested,
      oraclePriceUsd: st.oraclePriceUsd,
      marketPaused: false,
      risk: { ...this.config.risk, hardCapUsdc: st.def.hardCapUsdc, liquidationThresholdBps: st.def.liquidationThresholdBps },
      quoteV2AtSize: st.quoteV2AtSize,
      v3Bids: st.v3Bids,
      v2RouteDescription: st.v2RouteDescription,
      marketOpenDebtUsdc: openDebt,
      attackCostUsdc: attackCost,
      attackCostSafetyFactor: this.config.risk.attackCostSafetyFactor ?? 0.5,
    });
    if (live.attackCost) {
      det.attackCostUsdc = live.attackCost.totalCostUsd;
      det.attackCostDetail = {
        targetRisePct: live.attackCost.targetRisePct,
        isLowerBound: live.attackCost.isLowerBound,
        venues: [live.attackCost.pool, ...live.attackCost.books].map((v) => ({ venue: v.venue, costUsd: v.costUsd })),
      };
    }
    const strategy = await this.strategyAgent.decideStrategy({
      deterministic: det,
      telemetry: st.v3Telemetry,
      v2DepthUsdc: st.v2ReserveUsdc,
      activeOpenDebtUsdc: openDebt,
      minLtvBps: this.config.risk.minLtvBps,
    });
    const approved = strategy.proposedApprovedUsdc;
    const action =
      det.circuitBreakerTriggered || strategy.strategyAction === "CIRCUIT_BREAKER_PAUSE"
        ? "REFUSE AND PAUSE THE MARKET"
        : approved <= 0
          ? "REFUSE"
          : approved < requested
            ? `LEND ${usd(approved)} (asked ${usd(requested)})`
            : `LEND ${usd(approved)}`;

    // A naive lender trusts one price: the on-chain feed for the Bonzo shape, the pool otherwise.
    const naivePrice = kind === "oracle_pump" ? st.oraclePriceUsd : st.quoteV2AtSize(1) / 1;
    const naiveValue = collateral * naivePrice;
    const naiveLoan = Math.min(requested, naiveValue * 0.7);
    const realValue = collateral * live.oraclePriceUsd;
    const naiveLoss = Math.max(0, naiveLoan - realValue);

    const evidence = [
      `Live ORCA today: oracle ${px(live.oraclePriceUsd)} each, Jupiter sells at ${px(live.quoteV2AtSize(1))} each.`,
      `In this scenario: oracle ${kind === "oracle_pump" ? "pushed to an absurd price" : px(st.oraclePriceUsd)}, pool ${px(st.quoteV2AtSize(1))}.`,
      `Real value of ${collateral.toLocaleString("en-US")} ORCA at today's oracle price: ${usd(realValue)}.`,
    ];
    if (attackCost !== undefined) {
      evidence.push(
        `Faking ORCA up ${live.attackCost!.targetRisePct}% on the Solana pools, Gate and MEXC takes ${live.attackCost!.isLowerBound ? "at least " : "about "}${usd(attackCost)} of buying right now, so Colending keeps total ORCA lending under ${usd(attackCost * (this.config.risk.attackCostSafetyFactor ?? 0.5))}.`
      );
    }
    if (openDebt) evidence.push(`Already lent against ORCA: ${usd(openDebt)}.`);

    return {
      kind,
      title: sc.title,
      story: sc.story,
      simulated: true,
      evidence,
      naive: {
        action: `LEND ${usd(naiveLoan)}`,
        outcome:
          naiveLoss > 0
            ? `Loses about ${usd(naiveLoss)}: the collateral is really worth ${usd(realValue)}.`
            : `Lends against a price that is not real.`,
      },
      koRema: {
        action,
        amountUsdc: approved,
        reasoning: checkedReasoning(strategy.reasoning, buildUnderwriteFacts(det), det, strategy),
        model: strategy.modelUsed,
        guardrailNote: strategy.guardrailNote,
        decidedBy: strategy.clampedByGuardrail
          ? "rule_overruled"
          : det.circuitBreakerTriggered || det.action === "REJECT"
            ? "rule_agreed"
            : "ai",
        reasonCode: det.reasonCode,
      },
      ranAt: new Date().toISOString(),
    };
  }

  private async runDefend(kind: ScenarioKind, live: LiveMarketState, ltvCeilingBps: number): Promise<ScenarioResult> {
    const sc = SCENARIOS[kind];
    const collateral = sc.market === "jitosol" ? 5 : 2_000;
    const sym = live.def.symbol;
    // The loan was opened yesterday at the limit, against today's real exchange value.
    const debt = Math.round(collateral * live.oraclePriceUsd * (ltvCeilingBps / 10_000) * 100) / 100;
    const st = perturb(live, sc.poolFactor, sc.cexFactor, false);
    const a = assessDefense(st, { loanId: 0, collateralAmount: collateral, totalDebtUsdc: debt }, this.holdPolicy());
    const decision: DefenseDecision = await this.strategyAgent.decideDefense(a.ctx);

    const dumpSale = computeExitQuote(st.quoteV2AtSize, st.v3Bids, collateral).bestExitUsdc;
    const fairValue = collateral * st.oraclePriceUsd;
    const naiveOutcome =
      kind === "pool_dump"
        ? `Sells all ${collateral.toLocaleString("en-US")} ORCA into the dumped pools for about ${usd(dumpSale)}, worth ${usd(fairValue)} on the exchanges. The borrower loses about ${usd(Math.max(0, fairValue - dumpSale))} and the attacker buys it cheap.`
        : kind === "jitosol_depeg"
          ? `Sells all ${collateral.toLocaleString("en-US")} jitoSOL at the discount for about ${usd(dumpSale)}, though the stake pool redeems it for about ${usd(fairValue)} of SOL. The borrower loses about ${usd(Math.max(0, fairValue - dumpSale))}.`
          : `Sells all ${collateral.toLocaleString("en-US")} ORCA in one go for about ${usd(dumpSale)}, taking the full price impact at once.`;

    const action =
      decision.action === "HOLD"
        ? "HOLD: DO NOT SELL INTO THIS POOL"
        : decision.action === "PARTIAL_UNWIND"
          ? `SELL ${decision.sellTokens.toLocaleString("en-US")} ${sym} EARLY IN ${decision.chunkCount} CHUNK(S)`
          : `LIQUIDATE IN ${decision.chunkCount} CHUNKS`;

    return {
      kind,
      title: sc.title,
      story: sc.story,
      simulated: true,
      evidence: [
        `Loan: ${collateral.toLocaleString("en-US")} ${sym}, debt ${usd(debt)}.`,
        `Pool sale value now: ${usd(a.exitValueUsdc)}. Exit health ${a.health.toFixed(3)}.`,
        `Exchange value: ${usd(fairValue)}. Exchange health ${a.cexHealth.toFixed(3)}.`,
        `Pool is ${(a.poolDiscountBps / 100).toFixed(1)}% below the exchanges.`,
        a.ctx.holdAllowed ? `Rulebook allows holding: ${a.ctx.holdReason}` : `Rulebook forbids holding: ${a.ctx.holdReason}`,
      ],
      naive: { action: "LIQUIDATE EVERYTHING NOW", outcome: naiveOutcome },
      koRema: {
        action,
        sellTokens: decision.sellTokens,
        chunks: decision.chunkCount,
        verdict: decision.verdict,
        reasoning: decision.reasoning,
        model: decision.modelUsed,
        guardrailNote: decision.guardrailNote,
        decidedBy: decision.clampedByGuardrail ? "rule_overruled" : a.ctx.holdAllowed ? "ai" : "rule_agreed",
      },
      ranAt: new Date().toISOString(),
    };
  }
}
