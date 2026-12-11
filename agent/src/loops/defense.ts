import { BN } from "@coral-xyz/anchor";
import { PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { DecisionRecord, MARKET_KEYS, MarketKey, MarketSnapshot } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { LiveMarketState, MarketDataService } from "../adapters/marketData.js";
import { clampDefenseDecision, DefenseDecision, StrategyAgent } from "../adapters/strategyAgent.js";
import { computeExitHealthFactor } from "../math/valuation.js";
import { Chain } from "../solana/chain.js";
import { KoRemaAccounts, OnChainLoan } from "../solana/accounts.js";
import { assessDefense, HoldPolicy, WARNING_HEALTH } from "./defenseContext.js";
import { replaySetupInProgress } from "../api/demoActions.js";
import { perturb } from "../scenarios/scenarioLab.js";

export interface DefenseCycleReport {
  timestamp: string;
  marketsChecked: MarketSnapshot[];
  exposureCapUpdates: Array<{ market: string; capUsdc: number; signature: string }>;
  warningsIssued: number[];
  defenseDecisions: Array<{ loanId: number; decision: DefenseDecision }>;
  liquidationsExecuted: Array<{
    loanId: number;
    chunks: number;
    collateralSold: number;
    signatures: string[];
  }>;
  circuitBreakersTripped: string[];
  circuitBreakersReset: string[];
}

export { WARNING_HEALTH };

/** The exposure cap follows the live cost to fake the price, but only on real changes. */
const CAP_CHANGE_RATIO = 0.2;
const CAP_MIN_INTERVAL_MS = 30 * 60_000;

const toRaw = (amount: number, decimals: number) => new BN(Math.floor(amount * 10 ** decimals).toString());

/**
 * Loop 2: watches every market and every open loan.
 * - Pauses a market when the oracle and the real sell price split, and resumes it when they agree again.
 * - Keeps each market's on-chain exposure cap at the rulebook share of the live cost to fake its price.
 * - For loans whose exit health drops into the warning band, asks the AI to HOLD, unwind part early,
 *   or liquidate in N chunks, clamps that inside the guardrails, and executes it on the program.
 * Every action goes out with its decision memo right before it, in the same transaction.
 */
export class DefenseLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** When the loop last finished checking every market and open loan (ms since epoch). */
  lastCycleAt = 0;
  private readonly capSetAt = new Map<MarketKey, number>();
  private readonly lastDefenseAt = new Map<number, number>();
  private readonly holdStartedAt = new Map<number, number>();
  private readonly lastStatus = new Map<string, string>();
  private statusPrimed = false;
  private policyOverrides: Partial<{ maxHoldMinutes: number; holdMinCexHealth: number; maxDivergenceBps: number }> = {};

  constructor(
    private readonly config: AgentConfig,
    private readonly marketData: MarketDataService,
    private readonly chain: Chain,
    private readonly accounts: KoRemaAccounts,
    private readonly strategyAgent?: StrategyAgent
  ) {}

  private record(state: LiveMarketState, eventType: DecisionRecord["eventType"], payload: Record<string, unknown>, rationale: string, loan?: OnChainLoan): DecisionRecord {
    return {
      protocol: "ko-rema",
      version: "1.0",
      eventType,
      market: state.def.symbol,
      account: state.def.account,
      timestamp: new Date().toISOString(),
      ...(loan ? { loanId: loan.loanId, borrower: loan.borrower } : {}),
      payload,
      rationale,
    };
  }

  private async statusIx(state: LiveMarketState, pause: boolean) {
    const m = this.chain.program.methods;
    const builder = pause ? m.pauseMarket() : m.unpauseMarket();
    return builder
      .accountsPartial({
        signer: this.chain.requireAgent().publicKey,
        config: this.chain.pda.config(),
        market: new PublicKey(state.def.account),
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();
  }

  async runCycle(): Promise<DefenseCycleReport> {
    const report: DefenseCycleReport = {
      timestamp: new Date().toISOString(),
      marketsChecked: [],
      exposureCapUpdates: [],
      warningsIssued: [],
      defenseDecisions: [],
      liquidationsExecuted: [],
      circuitBreakersTripped: [],
      circuitBreakersReset: [],
    };

    const limit = this.config.risk.maxDivergenceBps;
    const writable = this.accounts.isWritable();

    for (const key of MARKET_KEYS) {
      let state: LiveMarketState;
      try {
        state = await this.marketData.loadMarketState(key);
      } catch (err) {
        console.error(`[colending/loop2] ${key} market data unavailable this cycle:`, err);
        continue;
      }
      report.marketsChecked.push(state.snapshot);
      if (!writable || !state.def.account) continue;

      // Circuit breaker: oracle and real sell price split apart.
      if (state.snapshot.spotDivergenceBps > limit && !state.paused && !(state.def.longTail && replaySetupInProgress())) {
        this.marketData.setPaused(key, true);
        state.snapshot.status = "paused";
        report.circuitBreakersTripped.push(state.def.symbol);
        const gap = state.snapshot.spotDivergenceBps > 100_000 ? "over 1,000" : (state.snapshot.spotDivergenceBps / 100).toFixed(2);
        await this.chain.sendDecision(
          this.record(
            state,
            "CIRCUIT_BREAKER_TRIPPED",
            {
              oraclePriceUsd: state.snapshot.oraclePriceUsd,
              oracleSource: state.oracleSource,
              exitPriceUsd: state.snapshot.exitPriceUsd,
              spotDivergenceBps: state.snapshot.spotDivergenceBps,
              thresholdBps: limit,
            },
            `Circuit breaker tripped for ${state.def.symbol}: oracle and real sell price differ by ${gap}% (limit ${(limit / 100).toFixed(2)}%). Market paused.`
          ),
          [await this.statusIx(state, true)]
        );
      }

      // Reset: paused, no replay running, and the two prices agree again (well inside the limit).
      if (state.paused && !state.oracleReplayActive && state.snapshot.spotDivergenceBps < limit / 2) {
        await this.chain.sendDecision(
          this.record(
            state,
            "CIRCUIT_BREAKER_RESET",
            {
              oraclePriceUsd: state.snapshot.oraclePriceUsd,
              oracleSource: state.oracleSource,
              exitPriceUsd: state.snapshot.exitPriceUsd,
              spotDivergenceBps: state.snapshot.spotDivergenceBps,
            },
            `${state.def.symbol} oracle and real sell price agree again (gap ${(state.snapshot.spotDivergenceBps / 100).toFixed(2)}%). Market resumed.`
          ),
          [await this.statusIx(state, false)]
        );
        this.marketData.setPaused(key, false);
        state.snapshot.status = "active";
        report.circuitBreakersReset.push(state.def.symbol);
      }

      await this.syncExposureCap(key, state, report).catch((err) =>
        console.error(`[colending/loop2] exposure cap update failed for ${key}:`, err)
      );
    }

    await this.trackOutcomes().catch((err) => console.error("[colending/loop2] outcome tracking failed:", err));

    if (writable) {
      const activeLoans = await this.accounts.fetchActiveLoans();
      for (const loan of activeLoans) {
        try {
          await this.defendLoan(loan, report);
        } catch (err) {
          console.error(`[colending/loop2] Defense failed for loan #${loan.loanId}:`, err);
        }
      }
    }

    return report;
  }

  /**
   * The program refuses any loan that would push a market's open principal above its exposure cap.
   * The agent sets that cap to the rulebook share (attackCostSafetyFactor) of the live cost to fake
   * the market's price, so faking the price always costs more than it could take.
   */
  private async syncExposureCap(key: MarketKey, state: LiveMarketState, report: DefenseCycleReport): Promise<void> {
    if (!state.attackCost || !(state.attackCost.totalCostUsd > 0)) return;
    const factor = this.config.risk.attackCostSafetyFactor ?? 0.5;
    const desired = Math.floor(state.attackCost.totalCostUsd * factor);
    const onChain = await this.accounts.readMarket(key);
    const current = onChain.exposureCapUsdc;
    const changed = current <= 0 || Math.abs(desired - current) / Math.max(current, 1) >= CAP_CHANGE_RATIO;
    const last = this.capSetAt.get(key) ?? 0;
    if (!changed || (current > 0 && Date.now() - last < CAP_MIN_INTERVAL_MS)) return;
    const ix = await this.chain.program.methods
      .setExposureCap(toRaw(desired, 6))
      .accountsPartial({
        signer: this.chain.requireAgent().publicKey,
        config: this.chain.pda.config(),
        market: new PublicKey(state.def.account),
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();
    const sent = await this.chain.sendDecision(
      this.record(
        state,
        "EXPOSURE_CAP_SET",
        {
          capUsdc: desired,
          previousCapUsdc: current,
          attackCostUsd: state.attackCost.totalCostUsd,
          attackCostIsLowerBound: state.attackCost.isLowerBound,
          targetRisePct: state.attackCost.targetRisePct,
          safetyFactor: factor,
        },
        `${state.def.symbol} lending capped at $${desired.toLocaleString("en-US")}: faking its price up ${state.attackCost.targetRisePct}% costs ${state.attackCost.isLowerBound ? "at least " : "about "}$${Math.round(state.attackCost.totalCostUsd).toLocaleString("en-US")} right now, and total lending stays under ${factor} of that.`
      ),
      [ix]
    );
    this.capSetAt.set(key, Date.now());
    report.exposureCapUpdates.push({ market: state.def.symbol, capUsdc: desired, signature: sent.signature });
  }

  /** When a loan closes, the program has written the outcome; the agent updates the credit tier. */
  private async trackOutcomes(): Promise<void> {
    if (!this.accounts.isWritable()) return;
    const loans = await this.accounts.fetchAllLoans();
    for (const loan of loans) {
      const prev = this.lastStatus.get(loan.account);
      this.lastStatus.set(loan.account, `${loan.loanId}:${loan.status}`);
      if (!this.statusPrimed || prev !== `${loan.loanId}:ACTIVE`) continue;
      if (loan.status === "REPAID" || loan.status === "LIQUIDATED") {
        await this.accounts
          .refreshCreditTier(loan.borrower, loan.loanId)
          .catch((err) => console.error(`[colending/loop2] credit update for loan #${loan.loanId} failed:`, err));
      }
    }
    this.statusPrimed = true;
  }

  holdPolicy(): HoldPolicy {
    return {
      maxHoldMinutes: this.policyOverrides.maxHoldMinutes ?? 30,
      holdMinCexHealth: this.policyOverrides.holdMinCexHealth ?? 1.05,
      minPoolDiscountBps: this.policyOverrides.maxDivergenceBps ?? this.config.risk.maxDivergenceBps,
      maxSlippageBps: this.config.risk.maxSlippageBps,
    };
  }

  /** Values read from the on-chain rulebook (Policy account) override the env defaults. */
  setPolicyOverrides(p: Partial<{ maxHoldMinutes: number; holdMinCexHealth: number; maxDivergenceBps: number }>) {
    this.policyOverrides = { ...this.policyOverrides, ...p };
  }

  private async defendLoan(loan: OnChainLoan, report: DefenseCycleReport): Promise<void> {
    const state = await this.marketData.loadMarketState(loan.marketKey, [loan.collateralAmount]);
    const { health, ctx } = assessDefense(state, loan, this.holdPolicy(), this.holdStartedAt.get(loan.loanId));
    if (health >= WARNING_HEALTH) {
      this.holdStartedAt.delete(loan.loanId);
      return;
    }

    // Do not re-ask the model about the same loan every cycle while it is above 1.
    const last = this.lastDefenseAt.get(loan.loanId) ?? 0;
    if (health >= 1 && Date.now() - last < 10 * 60_000) return;
    // While holding through a suspected dump, re-check every 3 minutes.
    if (health < 1 && this.holdStartedAt.has(loan.loanId) && Date.now() - last < 3 * 60_000) return;
    this.lastDefenseAt.set(loan.loanId, Date.now());

    report.warningsIssued.push(loan.loanId);
    const decision = this.strategyAgent ? await this.strategyAgent.decideDefense(ctx) : clampDefenseDecision({}, ctx, "rules-only");
    report.defenseDecisions.push({ loanId: loan.loanId, decision });

    await this.chain.sendDecision(
      this.record(
        state,
        "DEFENSE_DECISION",
        {
          exitHealthFactor: health,
          exchangeHealthFactor: ctx.cexHealth,
          poolBelowExchangeBps: ctx.poolDiscountBps,
          holdAllowed: ctx.holdAllowed,
          exitValueUsdc: ctx.exitValueUsdc,
          totalDebtUsdc: loan.totalDebtUsdc,
          action: decision.action,
          sellTokens: decision.sellTokens,
          chunkCount: decision.chunkCount,
          model: decision.modelUsed,
          clampedByGuardrail: decision.clampedByGuardrail,
          guardrailNote: decision.guardrailNote,
        },
        decision.reasoning,
        loan
      )
    );

    if (decision.action === "HOLD" || decision.sellTokens <= 0) {
      if (health < 1 && !this.holdStartedAt.has(loan.loanId)) this.holdStartedAt.set(loan.loanId, Date.now());
      return;
    }
    this.holdStartedAt.delete(loan.loanId);
    const liq = await this.executeChunkedSale(loan, state, decision.sellTokens, decision.chunkCount, decision.action === "PARTIAL_UNWIND");
    report.liquidationsExecuted.push(liq);
  }

  /**
   * Drill: runs the real defense path on one loan with every Jupiter quote scaled by `poolFactor`
   * (0.88 = the pools sell 12% lower), so a loan that opened healthy enters the warning band without
   * waiting for the market. The AI decides as it would live. `forceAction` exists only for a run with
   * no model configured. Both are written into the decision memo, so the log never passes a drill
   * off as a market event.
   */
  async drillLoan(loan: OnChainLoan, poolFactor: number, forceAction?: DefenseDecision["action"]) {
    const real = await this.marketData.loadMarketState(loan.marketKey, [loan.collateralAmount]);
    const state = perturb(real, poolFactor, 1, false);
    state.paused = real.paused;
    const { health, ctx } = assessDefense(state, loan, this.holdPolicy());
    let decision = this.strategyAgent ? await this.strategyAgent.decideDefense(ctx) : clampDefenseDecision({}, ctx, "rules-only");
    if (forceAction) {
      decision = clampDefenseDecision(
        { action: forceAction, unwindPct: 30, chunkCount: 1, reasoning: `Operator-forced ${forceAction} for the drill (no model configured).` },
        ctx,
        `operator-forced (${decision.modelUsed})`
      );
    }
    const drill = { poolFactor, forced: Boolean(forceAction) };
    const memo = await this.chain.sendDecision(
      this.record(
        state,
        "DEFENSE_DECISION",
        {
          drill,
          exitHealthFactor: health,
          exchangeHealthFactor: ctx.cexHealth,
          action: decision.action,
          sellTokens: decision.sellTokens,
          chunkCount: decision.chunkCount,
          model: decision.modelUsed,
          clampedByGuardrail: decision.clampedByGuardrail,
        },
        `Drill (Jupiter quotes x${poolFactor}): ${decision.reasoning}`,
        loan
      )
    );
    const sale =
      decision.action === "HOLD" || decision.sellTokens <= 0
        ? null
        : await this.executeChunkedSale(loan, state, decision.sellTokens, decision.chunkCount, decision.action === "PARTIAL_UNWIND", poolFactor);
    return { health, decision, decisionSignature: memo.signature, sale };
  }

  /**
   * Sells collateral in chunks, each with a fresh Jupiter quote for that exact chunk.
   * On devnet the collateral is a test mint with no pools, so the agent fills each chunk itself at
   * the live mainnet Jupiter quote (it pays that USDC into the vault and takes the chunk), the same
   * price a real sale through Jupiter would get. The program enforces the minimum out.
   */
  private async executeChunkedSale(
    loan: OnChainLoan,
    state: LiveMarketState,
    totalTokens: number,
    chunkCount: number,
    unwind: boolean,
    /** Drill only: scales the fresh quotes, and says so in each chunk's memo. */
    drillPoolFactor?: number
  ) {
    const agent = this.chain.requireAgent().publicKey;
    const def = state.def;
    const market = new PublicKey(def.account);
    const collateralMint = new PublicKey(def.mint);
    const usdcMint = new PublicKey(this.config.usdcMint);
    const borrower = new PublicKey(loan.borrower);
    const fillerCollateral = getAssociatedTokenAddressSync(collateralMint, agent);
    const fillerUsdc = getAssociatedTokenAddressSync(usdcMint, agent);
    const pre = [createAssociatedTokenAccountIdempotentInstruction(agent, fillerCollateral, agent, collateralMint)];

    const n = Math.max(1, chunkCount);
    const base = Math.floor((totalTokens / n) * 10_000) / 10_000;
    const chunks = Array.from({ length: n }, (_, i) => (i === n - 1 ? Math.round((totalTokens - base * (n - 1)) * 10_000) / 10_000 : base));

    let remaining = loan.collateralAmount;
    let debt = loan.totalDebtUsdc;
    let sold = 0;
    const signatures: string[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const sellSize = Math.min(chunks[i], remaining);
      if (sellSize <= 0) break;
      // Fresh real quote for this exact chunk.
      const live = await this.marketData.loadMarketState(loan.marketKey, [sellSize, Math.max(remaining - sellSize, 0)]);
      const fresh = drillPoolFactor ? perturb(live, drillPoolFactor, 1, false) : live;
      const usdcOut = Math.floor(fresh.quoteV2AtSize(sellSize) * 1e6) / 1e6;
      const minOutUsdc = Math.max(0.01, usdcOut * (1 - this.config.risk.maxSlippageBps / 10_000));
      const leftAfter = remaining - sellSize;
      const debtAfter = Math.max(0, debt - usdcOut);
      const healthAfter = debtAfter > 0 ? computeExitHealthFactor(fresh.quoteV2AtSize(leftAfter), debtAfter, def.liquidationThresholdBps) : 9.99;
      const closes = leftAfter <= 0 || usdcOut >= debt;
      const useUnwind = unwind && !closes;

      const method = useUnwind ? this.chain.program.methods.partialUnwind : this.chain.program.methods.liquidate;
      const ix = await method(
        toRaw(sellSize, def.decimals),
        toRaw(usdcOut, 6),
        toRaw(minOutUsdc, 6),
        Math.min(65_535, Math.round(healthAfter * 10_000))
      )
        .accountsPartial({
          agent,
          config: this.chain.pda.config(),
          market,
          loan: new PublicKey(loan.account),
          credit: this.chain.pda.credit(borrower),
          collateralMint,
          usdcMint,
          collateralVault: this.chain.pda.collateralVault(market),
          usdcVault: this.chain.pda.usdcVault(),
          fillerCollateral,
          fillerUsdc,
          borrowerCollateral: getAssociatedTokenAddressSync(collateralMint, borrower),
          borrowerUsdc: getAssociatedTokenAddressSync(usdcMint, borrower),
          instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        })
        .instruction();

      const sent = await this.chain.sendDecision(
        this.record(
          state,
          "LIQUIDATION_CHUNK",
          {
            action: useUnwind ? "PARTIAL_UNWIND" : "LIQUIDATE",
            chunkIndex: i + 1,
            totalPlannedChunks: chunks.length,
            collateralChunk: sellSize,
            quotedUsdcOut: Math.round(usdcOut * 100) / 100,
            minUsdcOut: Math.round(minOutUsdc * 100) / 100,
            healthAfter: Math.round(healthAfter * 1000) / 1000,
            quoteRoute: fresh.v2RouteDescription,
            ...(drillPoolFactor ? { drill: { poolFactor: drillPoolFactor } } : {}),
          },
          `${drillPoolFactor ? `Drill (Jupiter quotes x${drillPoolFactor}): ` : ""}${useUnwind ? "Selling early" : "Liquidating"}: chunk ${i + 1}/${chunks.length} (${sellSize} ${def.symbol}) at the live Jupiter quote $${usdcOut.toFixed(2)}, minimum $${minOutUsdc.toFixed(2)}.`,
          loan
        ),
        [ix],
        pre
      );
      signatures.push(sent.signature);

      remaining = Math.max(0, leftAfter);
      debt = debtAfter;
      sold += sellSize;
      const updated = await this.chain.program.account.loan.fetch(new PublicKey(loan.account));
      if (updated.status !== 1) break;
    }

    return { loanId: loan.loanId, chunks: signatures.length, collateralSold: Math.round(sold * 10_000) / 10_000, signatures };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.runCycle();
        this.lastCycleAt = Date.now();
      } catch (err) {
        console.error("[colending/loop2] Defense cycle error:", err);
      } finally {
        this.running = false;
      }
    }, this.config.defensePollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
