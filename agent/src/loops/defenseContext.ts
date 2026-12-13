import { LiveMarketState } from "../adapters/marketData.js";
import { DefenseContext } from "../adapters/strategyAgent.js";
import {
  computeExitHealthFactor,
  computeExitQuote,
  computeLiquidationCapacityUsdc,
} from "../math/valuation.js";

/** Below this exit health the AI is asked what to do; below 1.0 liquidation is the default. */
export const WARNING_HEALTH = 1.15;

/** A pool discount from here up is reported as a gap, even when it is too small to allow a hold. */
const NOTABLE_DISCOUNT_BPS = 100;

export interface HoldPolicy {
  /** Longest the agent may refuse to liquidate into a suspected manipulated dump. */
  maxHoldMinutes: number;
  /** Health at the exchange price must stay at or above this to hold. */
  holdMinCexHealth: number;
  /** The pool must sit at least this far below the exchange price to count as a suspected dump. */
  minPoolDiscountBps: number;
  maxSlippageBps: number;
}

export interface LoanLike {
  loanId: number;
  collateralAmount: number;
  totalDebtUsdc: number;
}

export interface DefenseAssessment {
  health: number;
  cexHealth: number;
  poolDiscountBps: number;
  exitValueUsdc: number;
  ctx: DefenseContext;
}

/**
 * Everything the defense decision needs, computed the same way for live loans and for the
 * scenario lab. Two healths are measured:
 * - exit health: what the collateral sells for through Jupiter right now
 * - exchange health: what it is worth at the independent exchange price
 * When the pool has fallen far below the exchanges while the exchanges say the loan is still
 * safe, the dump looks manufactured: selling into it would hand the attacker the collateral
 * cheap. The agent may then hold instead of liquidating, inside the policy limits.
 */
export function assessDefense(
  state: LiveMarketState,
  loan: LoanLike,
  policy: HoldPolicy,
  holdStartedAt?: number
): DefenseAssessment {
  const exitQuote = computeExitQuote(state.quoteV2AtSize, state.v3Bids, loan.collateralAmount, state.v2RouteDescription);
  const lt = state.def.liquidationThresholdBps;
  const health = computeExitHealthFactor(exitQuote.bestExitUsdc, loan.totalDebtUsdc, lt);
  const oracleValue = loan.collateralAmount * state.oraclePriceUsd;
  const cexHealth = computeExitHealthFactor(oracleValue, loan.totalDebtUsdc, lt);

  // Spot gap between the exchange price and the pool, measured on a small sale.
  const probe = Math.max(loan.collateralAmount * 0.001, 1e-4);
  const spot = computeExitQuote(state.quoteV2AtSize, state.v3Bids, probe).effectiveExitPriceUsd;
  const poolDiscountBps =
    state.oraclePriceUsd > 0 && spot < state.oraclePriceUsd
      ? Math.round(((state.oraclePriceUsd - spot) / state.oraclePriceUsd) * 10_000)
      : 0;

  const heldMinutes = holdStartedAt ? (Date.now() - holdStartedAt) / 60_000 : 0;
  const suspectedDump = poolDiscountBps >= policy.minPoolDiscountBps;
  const holdAllowed =
    suspectedDump &&
    !state.oracleReplayActive &&
    cexHealth >= policy.holdMinCexHealth &&
    heldMinutes < policy.maxHoldMinutes;
  // A gap under the rulebook's limit is not "agreement": say how big it is, so this line never
  // contradicts the measured gap listed next to it in the facts.
  const holdReason = !suspectedDump
    ? poolDiscountBps >= NOTABLE_DISCOUNT_BPS
      ? `Pool is ${(poolDiscountBps / 100).toFixed(1)}% below the exchanges, less than the ${policy.minPoolDiscountBps / 100}% gap the rulebook requires before a hold.`
      : "Pool is not meaningfully below the exchanges, so nothing suggests it was pushed down."
    : state.oracleReplayActive
      ? "The oracle itself is under a replay attack, so the exchange price cannot be trusted either."
      : cexHealth < policy.holdMinCexHealth
        ? `Even at the exchange price the loan is unsafe (health ${cexHealth.toFixed(3)}).`
        : heldMinutes >= policy.maxHoldMinutes
          ? `Already held ${Math.round(heldMinutes)} minutes, the limit is ${policy.maxHoldMinutes}.`
          : state.def.key === "jitosol"
            ? `jitoSOL trades ${(poolDiscountBps / 100).toFixed(1)}% below what the Jito stake pool redeems it for, while health at the redemption value is ${cexHealth.toFixed(3)}.`
            : `Pool is ${(poolDiscountBps / 100).toFixed(1)}% below the exchanges while the exchange health is ${cexHealth.toFixed(3)}.`;

  const cap = computeLiquidationCapacityUsdc(state.quoteV2AtSize, state.v3Bids, policy.maxSlippageBps, loan.collateralAmount);
  const maxChunkTokens = Math.max(cap.maxCollateralTokens, 1e-6);
  const minChunks = Math.max(1, Math.ceil(loan.collateralAmount / maxChunkTokens));

  const facts = [
    `Loan #${loan.loanId}: ${loan.collateralAmount} ${state.def.symbol} collateral, debt $${loan.totalDebtUsdc.toFixed(2)}.`,
    `Real Jupiter sell value for all collateral now: $${exitQuote.bestExitUsdc.toFixed(2)}. Exit health ${health.toFixed(3)} (warning below ${WARNING_HEALTH.toFixed(2)}, liquidation below 1.000).`,
    `Value at the exchange price (${state.oracleSource}): $${oracleValue.toFixed(2)}. Exchange health ${cexHealth.toFixed(3)}.`,
    `The pool is ${(poolDiscountBps / 100).toFixed(1)}% below the exchange price.`,
    `Recent exchange order book (${state.v3Telemetry.orderbookId ?? "none"}): ${state.v3Telemetry.recentTradeCount} trades, $${Math.round(state.v3Telemetry.recentVolumeUsdc)} volume, bid/ask skew ${state.v3Telemetry.bidAskSkew.toFixed(2)}, spread ${state.v3Telemetry.spreadBps} bps.`,
    `Largest single sale inside the ${(policy.maxSlippageBps / 100).toFixed(1)}% slippage cap: ${cap.maxCollateralTokens} ${state.def.symbol}.`,
    ...(state.def.key === "jitosol"
      ? [
          "jitoSOL has a second exit: the Jito stake pool redeems it for SOL at the pool rate (instantly for a fee, or at the end of the epoch, about two days, when unstaking), so the exchange-side value above is its redemption value. A pool discount to that value is a temporary depeg, not a loss, as long as SOL itself holds.",
        ]
      : []),
    holdAllowed
      ? `The rulebook permits a hold here (pool at least ${(policy.minPoolDiscountBps / 100).toFixed(0)}% below the exchanges, exchange health at least ${policy.holdMinCexHealth}, ${Math.max(0, Math.round(policy.maxHoldMinutes - heldMinutes))} minutes of hold time left). Whether to use it is your call.`
      : `The rulebook does not permit a hold: ${holdReason}`,
  ];

  return {
    health,
    cexHealth,
    poolDiscountBps,
    exitValueUsdc: exitQuote.bestExitUsdc,
    ctx: {
      loanId: loan.loanId,
      symbol: state.def.symbol,
      health,
      warningHealth: WARNING_HEALTH,
      collateralAmount: loan.collateralAmount,
      debtUsdc: loan.totalDebtUsdc,
      exitValueUsdc: exitQuote.bestExitUsdc,
      minChunks,
      facts,
      quoteLadder: state.quoteSamples.map((s) => ({ size: s.size, usdcOut: s.usdcOut })),
      telemetry: state.v3Telemetry,
      cexHealth,
      poolDiscountBps,
      holdAllowed,
      holdReason,
    },
  };
}
