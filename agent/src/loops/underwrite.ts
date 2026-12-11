import { BN } from "@coral-xyz/anchor";
import { PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { DecisionRecord, MarketKey, ValuationDecision } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { MarketDataService } from "../adapters/marketData.js";
import { StrategyAgent } from "../adapters/strategyAgent.js";
import { evaluateLoanRequest } from "../math/valuation.js";
import { CREDIT_TIER_LTV_ADJUST_BPS } from "../adapters/policy.js";
import { Chain } from "../solana/chain.js";
import { KoRemaAccounts } from "../solana/accounts.js";

export class UserInputError extends Error {}

export type BorrowOutcome = "approved" | "rejected" | "paused";

export interface BorrowDecisionResult {
  decision: ValuationDecision;
  outcome: BorrowOutcome;
  /**
   * Approved: the deposit_and_borrow transaction, decision memo first, already signed by the agent.
   * The borrower signs and sends it; nothing moves until they do.
   */
  transaction?: string;
  lastValidBlockHeight?: number;
  /** Rejected or paused: the agent's own transaction carrying the decision memo (and the pause). */
  signature?: string;
  memo: string;
  sha256: string;
  memoIsCompact: boolean;
}

export function toPublicKey(raw: string | undefined): PublicKey | null {
  if (!raw) return null;
  try {
    return new PublicKey(raw);
  } catch {
    return null;
  }
}

const toRaw = (amount: number, decimals: number) => new BN(Math.floor(amount * 10 ** decimals).toString());

/**
 * Loop 1: AI underwriting bounded by fixed safety rules.
 * 1. Reads the live oracle (Pyth + exchanges) and real Jupiter quotes for the exact size.
 * 2. Computes the safety envelope (min(oracle, exit), manipulation guard, capacity, attack-cost cap).
 * 3. Asks the AI for a strategy inside that envelope (it can only shrink a loan).
 * 4. Writes the decision as an SPL Memo, in the same transaction and right before the action.
 * 5. Approve: hands the borrower a deposit_and_borrow transaction the agent has co-signed.
 *    Reject: memo only. Manipulation: memo + pause_market.
 */
export class UnderwritingLoop {
  /** When the agent last answered a loan request (ms since epoch). */
  lastCheckAt = 0;
  decidedCount = 0;

  constructor(
    private readonly config: AgentConfig,
    private readonly marketData: MarketDataService,
    private readonly chain: Chain,
    private readonly accounts: KoRemaAccounts,
    private readonly strategyAgent: StrategyAgent
  ) {}

  async quoteRequest(
    marketKey: MarketKey,
    collateralAmount: number,
    requestedUsdc: number,
    borrower?: string
  ): Promise<ValuationDecision> {
    const state = await this.marketData.loadMarketState(marketKey, [collateralAmount]);
    const activeOpenDebtUsdc = await this.accounts.fetchActiveDebtUsdc(marketKey).catch(() => 0);

    // Borrower credit lives in their BorrowerCredit account (PDA seeded by their wallet).
    let credit: ValuationDecision["borrowerCredit"] | null = null;
    if (borrower && toPublicKey(borrower) && this.accounts.isReadable()) {
      try {
        const c = await this.accounts.readBorrowerCredit(borrower);
        credit = {
          account: c.account,
          tier: c.tier,
          adjustBps: CREDIT_TIER_LTV_ADJUST_BPS[c.tier] ?? 0,
          loansRepaid: c.loansRepaid,
          loansLiquidated: c.loansLiquidated,
        };
      } catch (err) {
        console.error("[colending/loop1] borrower credit unavailable:", err);
      }
    }

    const deterministic = evaluateLoanRequest({
      marketKey,
      collateralSymbol: state.def.symbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd: state.oraclePriceUsd,
      marketPaused: state.paused,
      risk: {
        ...this.config.risk,
        hardCapUsdc: state.def.hardCapUsdc,
        liquidationThresholdBps: state.def.liquidationThresholdBps,
      },
      quoteV2AtSize: state.quoteV2AtSize,
      v3Bids: state.v3Bids,
      v2RouteDescription: state.v2RouteDescription,
      marketOpenDebtUsdc: activeOpenDebtUsdc,
      attackCostUsdc: state.attackCost?.totalCostUsd,
      creditLtvAdjustBps: credit?.adjustBps ?? 0,
    });
    if (credit) deterministic.borrowerCredit = credit;
    if (state.attackCost) {
      deterministic.attackCostUsdc = state.attackCost.totalCostUsd;
      deterministic.attackCostDetail = {
        targetRisePct: state.attackCost.targetRisePct,
        isLowerBound: state.attackCost.isLowerBound,
        venues: [state.attackCost.pool, ...state.attackCost.books].map((v) => ({ venue: v.venue, costUsd: v.costUsd })),
      };
    }

    const strategy = await this.strategyAgent.decideStrategy({
      deterministic,
      telemetry: state.v3Telemetry,
      v2DepthUsdc: state.v2ReserveUsdc,
      activeOpenDebtUsdc,
      minLtvBps: this.config.risk.minLtvBps,
    });

    // Apply the AI's bounded strategy (it can tighten LTV or downsize further, never loosen).
    const finalApprovedUsdc = strategy.proposedApprovedUsdc;
    const finalAction =
      strategy.strategyAction === "CIRCUIT_BREAKER_PAUSE" || strategy.strategyAction === "REJECT" || finalApprovedUsdc <= 0
        ? "REJECT"
        : finalApprovedUsdc < requestedUsdc
          ? "DOWNSIZE_APPROVE"
          : "APPROVE";

    return {
      ...deterministic,
      effectiveLtvBps: strategy.proposedLtvBps,
      approvedUsdc: finalApprovedUsdc,
      action: finalAction,
      circuitBreakerTriggered: deterministic.circuitBreakerTriggered || strategy.strategyAction === "CIRCUIT_BREAKER_PAUSE",
      strategy,
      explanation: strategy.reasoning,
    };
  }

  /** Decides a borrow request and either co-signs it, or logs the refusal (and pauses on manipulation). */
  async processLoanRequest(params: {
    marketKey: MarketKey;
    collateralAmount: number;
    requestedUsdc: number;
    borrower: string;
  }): Promise<BorrowDecisionResult> {
    if (!this.accounts.isWritable()) {
      throw new Error("The agent cannot sign on this deployment (SOLANA_AGENT_KEYPAIR or the deployment is missing).");
    }
    const borrower = toPublicKey(params.borrower);
    if (!borrower) throw new UserInputError("That wallet address doesn't look right.");
    const def = this.config.markets[params.marketKey];
    const state = await this.marketData.loadMarketState(params.marketKey, [params.collateralAmount]);
    const decision = await this.quoteRequest(params.marketKey, params.collateralAmount, params.requestedUsdc, params.borrower);
    this.lastCheckAt = Date.now();

    const record: DecisionRecord = {
      protocol: "ko-rema",
      version: "1.0",
      eventType: decision.circuitBreakerTriggered ? "CIRCUIT_BREAKER_TRIPPED" : "UNDERWRITE_DECISION",
      market: def.symbol,
      account: def.account,
      timestamp: new Date().toISOString(),
      borrower: params.borrower,
      payload: {
        action: decision.action,
        strategyAction: decision.strategy?.strategyAction,
        strategyModel: decision.strategy?.modelUsed,
        clampedByGuardrail: decision.strategy?.clampedByGuardrail ?? false,
        reasonCode: decision.reasonCode,
        collateralAmount: decision.collateralAmount,
        requestedUsdc: decision.requestedUsdc,
        approvedUsdc: decision.approvedUsdc,
        oraclePriceUsd: decision.oraclePriceUsd,
        oracleSource: state.oracleSource,
        exitQuoteSource: state.v2RouteDescription,
        oracleValueUsdc: decision.oracleValueUsdc,
        exitQuoteUsdc: decision.exitQuote.bestExitUsdc,
        spotDivergenceBps: decision.spotDivergenceBps,
        haircutBps: decision.haircutBps,
        effectiveLtvBps: decision.effectiveLtvBps,
        liquidationCapacityUsdc: decision.liquidationCapacityUsdc,
        attackCostUsdc: decision.attackCostUsdc,
        orderbookTelemetry: state.v3Telemetry,
        manipulationFlagged: decision.manipulationFlagged,
      },
      rationale: decision.explanation || decision.reasonCode,
    };

    const market = new PublicKey(def.account);
    const agent = this.chain.requireAgent().publicKey;

    if (decision.circuitBreakerTriggered) {
      this.marketData.setPaused(params.marketKey, true);
      const pauseIx = await this.chain.program.methods
        .pauseMarket()
        .accountsPartial({ signer: agent, config: this.chain.pda.config(), market, instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
        .instruction();
      const sent = await this.chain.sendDecision(record, [pauseIx]);
      this.decidedCount++;
      return { decision, outcome: "paused", signature: sent.signature, memo: sent.memo, sha256: sent.sha256, memoIsCompact: sent.compact };
    }

    if (decision.action === "REJECT") {
      const sent = await this.chain.sendDecision(record);
      this.decidedCount++;
      return { decision, outcome: "rejected", signature: sent.signature, memo: sent.memo, sha256: sent.sha256, memoIsCompact: sent.compact };
    }

    // Approve: one transaction, the decision memo right before deposit_and_borrow, co-signed by the agent.
    const collateralMint = new PublicKey(def.mint);
    const usdcMint = new PublicKey(this.config.usdcMint);
    const borrowerCollateral = getAssociatedTokenAddressSync(collateralMint, borrower);
    const borrowerUsdc = getAssociatedTokenAddressSync(usdcMint, borrower);
    const pre: TransactionInstruction[] = [
      createAssociatedTokenAccountIdempotentInstruction(borrower, borrowerUsdc, borrower, usdcMint),
    ];
    const ix = await this.chain.program.methods
      .depositAndBorrow(
        toRaw(params.collateralAmount, def.decimals),
        toRaw(params.requestedUsdc, 6),
        toRaw(decision.approvedUsdc, 6),
        toRaw(decision.exitQuote.bestExitUsdc, 6),
        Math.max(0, Math.min(65_535, Math.round(decision.haircutBps)))
      )
      .accountsPartial({
        borrower,
        agent,
        config: this.chain.pda.config(),
        policy: this.chain.pda.policy(),
        market,
        loan: this.chain.pda.loan(market, borrower),
        credit: this.chain.pda.credit(borrower),
        collateralMint,
        usdcMint,
        collateralVault: this.chain.pda.collateralVault(market),
        usdcVault: this.chain.pda.usdcVault(),
        borrowerCollateral,
        borrowerUsdc,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();
    const signed = await this.chain.partiallySignedDecision(record, [ix], borrower, pre);
    this.decidedCount++;
    return {
      decision,
      outcome: "approved",
      transaction: signed.transaction,
      lastValidBlockHeight: signed.lastValidBlockHeight,
      memo: signed.memo,
      sha256: signed.sha256,
      memoIsCompact: signed.compact,
    };
  }
}
