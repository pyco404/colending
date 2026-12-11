import { ExitQuoteBreakdown, MarketKey, ValuationDecision } from "@ko-rema/shared";

export interface OrderbookLevel {
  priceUsd: number;
  sizeTokens: number;
}

export interface RiskParameters {
  maxDivergenceBps: number;
  maxSlippageBps: number;
  baseLtvBps: number;
  minLtvBps: number;
  liquidationThresholdBps: number;
  hardCapUsdc: number;
  minLoanUsdc: number;
  /** Every loan must open with at least this exit health (rulebook; default MIN_OPENING_HEALTH). */
  minOpeningHealth?: number;
  attackCostSafetyFactor?: number;
}

export interface ValuationInput {
  marketKey: MarketKey;
  collateralSymbol: string;
  collateralAmount: number;
  requestedUsdc: number;
  oraclePriceUsd: number;
  marketPaused: boolean;
  risk: RiskParameters;
  quoteV2AtSize: (collateralSize: number) => number;
  v3Bids: OrderbookLevel[];
  v2RouteDescription?: string;
  /** Debt already open in this market; the slippage capacity is shared by every loan in it. */
  marketOpenDebtUsdc?: number;
  /**
   * Live cost to fake this collateral's price (oracle books + pool) up to the break-even point.
   * Total lending in the market stays below attackCostUsdc x attackCostSafetyFactor, so faking the
   * price always costs more than it could steal.
   */
  attackCostUsdc?: number;
  attackCostSafetyFactor?: number;
  /**
   * Borrower credit from their on-chain credit account: added to the LTV ceiling. Positive adjustments can
   * never push opening health below CREDIT_FLOOR_OPENING_HEALTH.
   */
  creditLtvAdjustBps?: number;
}

/** Even the best borrower opens above the 1.15 defense band. */
export const CREDIT_FLOOR_OPENING_HEALTH = 1.18;

/** Every loan must open with exit health at least this far above the liquidation line. */
export const MIN_OPENING_HEALTH = 1.25;

const BPS = 10_000;

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function walkOrderbookBids(
  bids: OrderbookLevel[],
  collateralAmount: number
): { filledTokens: number; proceedsUsdc: number; remainingTokens: number } {
  if (collateralAmount <= 0 || bids.length === 0) {
    return { filledTokens: 0, proceedsUsdc: 0, remainingTokens: Math.max(0, collateralAmount) };
  }

  const sorted = [...bids].sort((a, b) => b.priceUsd - a.priceUsd);
  let remaining = collateralAmount;
  let proceeds = 0;

  for (const level of sorted) {
    if (remaining <= 0) break;
    if (level.priceUsd <= 0 || level.sizeTokens <= 0) continue;
    const take = Math.min(remaining, level.sizeTokens);
    proceeds += take * level.priceUsd;
    remaining -= take;
  }

  return {
    filledTokens: collateralAmount - remaining,
    proceedsUsdc: roundUsd(proceeds),
    remainingTokens: remaining,
  };
}

export function computeExitQuote(
  quoteV2AtSize: (size: number) => number,
  v3Bids: OrderbookLevel[],
  collateralAmount: number,
  v2RouteDescription = "Jupiter quote"
): ExitQuoteBreakdown {
  if (collateralAmount <= 0) {
    return {
      venue: "combined",
      v2OutputUsdc: 0,
      v3OutputUsdc: 0,
      bestExitUsdc: 0,
      effectiveExitPriceUsd: 0,
      priceImpactBps: 0,
      routeDescription: v2RouteDescription,
    };
  }

  const tinySize = Math.max(collateralAmount * 0.001, 1e-4);
  const v2SpotOut = quoteV2AtSize(tinySize);
  const v2SpotPrice = tinySize > 0 ? v2SpotOut / tinySize : 0;
  const v3TopBid = v3Bids.length > 0 ? Math.max(...v3Bids.map((b) => b.priceUsd)) : 0;
  const bestSpotPrice = Math.max(v2SpotPrice, v3TopBid);

  const v2Only = Math.max(0, quoteV2AtSize(collateralAmount));
  const v3Walk = walkOrderbookBids(v3Bids, collateralAmount);
  const v3Pure = v3Walk.remainingTokens === 0 ? v3Walk.proceedsUsdc : 0;

  let splitBest = 0;
  let splitV3Used = 0;
  if (v3Walk.filledTokens > 0) {
    const overflowV2 =
      v3Walk.remainingTokens > 0 ? Math.max(0, quoteV2AtSize(v3Walk.remainingTokens)) : 0;
    splitBest = v3Walk.proceedsUsdc + overflowV2;
    splitV3Used = v3Walk.proceedsUsdc;
  }

  let bestExitUsdc = v2Only;
  let venue: ExitQuoteBreakdown["venue"] = "jupiter";
  let routeDescription = v2RouteDescription;

  if (v3Pure > bestExitUsdc && v3Pure >= splitBest) {
    bestExitUsdc = v3Pure;
    venue = "orderbook";
    routeDescription = "Order book";
  } else if (splitBest > bestExitUsdc && splitV3Used > 0) {
    bestExitUsdc = splitBest;
    venue = "combined";
    routeDescription = `${v2RouteDescription} + order book bids`;
  }

  const effectiveExitPriceUsd = collateralAmount > 0 ? bestExitUsdc / collateralAmount : 0;
  const priceImpactBps =
    bestSpotPrice > 0 && effectiveExitPriceUsd < bestSpotPrice
      ? Math.round(((bestSpotPrice - effectiveExitPriceUsd) / bestSpotPrice) * BPS)
      : 0;

  return {
    venue,
    v2OutputUsdc: roundUsd(v2Only),
    v3OutputUsdc: roundUsd(v3Walk.proceedsUsdc),
    bestExitUsdc: roundUsd(bestExitUsdc),
    effectiveExitPriceUsd: roundUsd(effectiveExitPriceUsd),
    priceImpactBps,
    routeDescription,
  };
}

export function computeLiquidationCapacityUsdc(
  quoteV2AtSize: (size: number) => number,
  v3Bids: OrderbookLevel[],
  maxSlippageBps: number,
  referenceTokenUnit: number
): { maxCollateralTokens: number; capacityUsdc: number } {
  const probeUnit = Math.max(referenceTokenUnit * 0.01, 1);
  const spotQuote = computeExitQuote(quoteV2AtSize, v3Bids, probeUnit);
  const spotPrice = spotQuote.effectiveExitPriceUsd;
  if (spotPrice <= 0) {
    return { maxCollateralTokens: 0, capacityUsdc: 0 };
  }

  let low = probeUnit;
  let high = probeUnit;
  for (let i = 0; i < 24; i++) {
    const q = computeExitQuote(quoteV2AtSize, v3Bids, high);
    const slipBps =
      spotPrice > 0 ? ((spotPrice - q.effectiveExitPriceUsd) / spotPrice) * BPS : BPS;
    if (slipBps > maxSlippageBps || q.bestExitUsdc <= 0) {
      break;
    }
    low = high;
    high *= 2;
    if (high > 100_000_000) break;
  }

  for (let i = 0; i < 20; i++) {
    const mid = (low + high) / 2;
    const q = computeExitQuote(quoteV2AtSize, v3Bids, mid);
    const slipBps =
      spotPrice > 0 ? ((spotPrice - q.effectiveExitPriceUsd) / spotPrice) * BPS : BPS;
    if (slipBps <= maxSlippageBps && q.bestExitUsdc > 0) {
      low = mid;
    } else {
      high = mid;
    }
  }

  const finalQuote = computeExitQuote(quoteV2AtSize, v3Bids, low);
  return {
    maxCollateralTokens: Math.floor(low * 100) / 100,
    capacityUsdc: roundUsd(finalQuote.bestExitUsdc),
  };
}

export function planLiquidationChunks(
  totalCollateralTokens: number,
  maxSingleChunkTokens: number
): number[] {
  if (totalCollateralTokens <= 0) return [];
  const safeChunk = Math.max(maxSingleChunkTokens, totalCollateralTokens * 0.1);
  if (totalCollateralTokens <= safeChunk) {
    return [Math.round(totalCollateralTokens * 10000) / 10000];
  }

  const chunks: number[] = [];
  let remaining = totalCollateralTokens;
  let guard = 0;
  while (remaining > 1e-6 && guard < 12) {
    const piece = Math.min(remaining, safeChunk);
    chunks.push(Math.round(piece * 10000) / 10000);
    remaining -= piece;
    guard++;
  }
  if (remaining > 1e-6 && chunks.length > 0) {
    chunks[chunks.length - 1] = Math.round((chunks[chunks.length - 1] + remaining) * 10000) / 10000;
  }
  return chunks;
}

export function computeExitHealthFactor(
  exitValueUsdc: number,
  totalDebtUsdc: number,
  liquidationThresholdBps: number
): number {
  if (totalDebtUsdc <= 0) return 999;
  const adjustedExit = (exitValueUsdc * liquidationThresholdBps) / BPS;
  return Math.round((adjustedExit / totalDebtUsdc) * 1000) / 1000;
}

/**
 * Deterministic Safety Guardrail & Invariant Calculator.
 * Establishes non-negotiable financial bounds (min(oracle, exit), manipulation guard,
 * slippage-capped liquidation capacity, hard per-loan cap) within which the AI Strategy Agent operates.
 */
export function evaluateLoanRequest(input: ValuationInput): ValuationDecision {
  const {
    marketKey,
    collateralSymbol,
    collateralAmount,
    requestedUsdc,
    oraclePriceUsd,
    marketPaused,
    risk,
    quoteV2AtSize,
    v3Bids,
    v2RouteDescription,
    marketOpenDebtUsdc = 0,
    attackCostUsdc,
    creditLtvAdjustBps = 0,
  } = input;
  const attackCostSafetyFactor = input.attackCostSafetyFactor ?? risk.attackCostSafetyFactor ?? 0.5;
  const minOpeningHealth = risk.minOpeningHealth ?? MIN_OPENING_HEALTH;

  const oracleValueUsdc = roundUsd(collateralAmount * oraclePriceUsd);
  const exitQuote = computeExitQuote(
    quoteV2AtSize,
    v3Bids,
    collateralAmount,
    v2RouteDescription
  );

  const spotProbeSize = Math.max(collateralAmount * 0.001, 1e-4);
  const spotExitQuote = computeExitQuote(
    quoteV2AtSize,
    v3Bids,
    spotProbeSize,
    v2RouteDescription
  );
  // Both directions count: an oracle pumped above the pool (Bonzo) and a pool pumped above an
  // independent oracle are both signs that one of the two prices is being manipulated.
  const spotExit = spotExitQuote.effectiveExitPriceUsd;
  const spotDivergenceBps =
    oraclePriceUsd > 0 && spotExit > 0
      ? Math.round((Math.abs(oraclePriceUsd - spotExit) / Math.min(oraclePriceUsd, spotExit)) * BPS)
      : oraclePriceUsd > 0
        ? BPS * 100
        : 0;

  const collateralValueUsdc = roundUsd(Math.min(oracleValueUsdc, exitQuote.bestExitUsdc));

  const haircutBps =
    oracleValueUsdc > 0 && exitQuote.bestExitUsdc < oracleValueUsdc
      ? Math.round(((oracleValueUsdc - exitQuote.bestExitUsdc) / oracleValueUsdc) * BPS)
      : 0;

  const { maxCollateralTokens, capacityUsdc } = computeLiquidationCapacityUsdc(
    quoteV2AtSize,
    v3Bids,
    risk.maxSlippageBps,
    Math.max(collateralAmount, 100)
  );

  const recommendedChunks = planLiquidationChunks(collateralAmount, maxCollateralTokens);
  const penaltyBps = Math.round(haircutBps * 0.75 + exitQuote.priceImpactBps * 0.5);
  // LTV ceiling: a loan at max LTV must open with exit health >= MIN_OPENING_HEALTH, so the
  // defense loop never has to act on a loan the moment it is approved.
  const baseCeilingBps = Math.floor(risk.liquidationThresholdBps / minOpeningHealth);
  const healthLtvCeilingBps =
    creditLtvAdjustBps >= 0
      ? Math.min(baseCeilingBps + creditLtvAdjustBps, Math.floor(risk.liquidationThresholdBps / CREDIT_FLOOR_OPENING_HEALTH))
      : Math.max(0, baseCeilingBps + creditLtvAdjustBps);
  const effectiveLtvBps = Math.min(
    healthLtvCeilingBps,
    Math.max(risk.minLtvBps, risk.baseLtvBps - penaltyBps)
  );
  const manipulationFlagged = spotDivergenceBps > risk.maxDivergenceBps;

  if (marketPaused) {
    return {
      marketKey,
      collateralSymbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd,
      oracleValueUsdc,
      exitQuote,
      collateralValueUsdc,
      haircutBps,
      spotDivergenceBps,
      effectiveLtvBps,
      liquidationCapacityUsdc: capacityUsdc,
      maxLoanUsdc: 0,
      approvedUsdc: 0,
      action: "REJECT",
      manipulationFlagged,
      circuitBreakerTriggered: false,
      recommendedChunks,
      reasonCode: "MARKET_PAUSED",
    };
  }

  if (manipulationFlagged) {
    return {
      marketKey,
      collateralSymbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd,
      oracleValueUsdc,
      exitQuote,
      collateralValueUsdc,
      haircutBps,
      spotDivergenceBps,
      effectiveLtvBps,
      liquidationCapacityUsdc: capacityUsdc,
      maxLoanUsdc: 0,
      approvedUsdc: 0,
      action: "REJECT",
      manipulationFlagged: true,
      circuitBreakerTriggered: true,
      recommendedChunks,
      reasonCode: `ORACLE_EXIT_DIVERGENCE_${spotDivergenceBps}_BPS`,
    };
  }

  if (exitQuote.bestExitUsdc <= 0) {
    return {
      marketKey,
      collateralSymbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd,
      oracleValueUsdc,
      exitQuote,
      collateralValueUsdc: 0,
      haircutBps,
      spotDivergenceBps,
      effectiveLtvBps,
      liquidationCapacityUsdc: 0,
      maxLoanUsdc: 0,
      approvedUsdc: 0,
      action: "REJECT",
      manipulationFlagged: false,
      circuitBreakerTriggered: false,
      recommendedChunks: [],
      reasonCode: "NO_EXIT_LIQUIDITY",
    };
  }

  const ltvCapUsdc = roundUsd((collateralValueUsdc * effectiveLtvBps) / BPS);
  const remainingCapacityUsdc = roundUsd(Math.max(0, capacityUsdc - Math.max(0, marketOpenDebtUsdc)));
  const attackCapUsdc =
    typeof attackCostUsdc === "number" && Number.isFinite(attackCostUsdc)
      ? roundUsd(Math.max(0, attackCostUsdc * attackCostSafetyFactor - Math.max(0, marketOpenDebtUsdc)))
      : Number.POSITIVE_INFINITY;
  const maxLoanUsdc = roundUsd(
    Math.max(0, Math.min(ltvCapUsdc, remainingCapacityUsdc, risk.hardCapUsdc, attackCapUsdc))
  );

  if (maxLoanUsdc < risk.minLoanUsdc) {
    return {
      marketKey,
      collateralSymbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd,
      oracleValueUsdc,
      exitQuote,
      collateralValueUsdc,
      haircutBps,
      spotDivergenceBps,
      effectiveLtvBps,
      liquidationCapacityUsdc: capacityUsdc,
      maxLoanUsdc,
      approvedUsdc: 0,
      action: "REJECT",
      manipulationFlagged: false,
      circuitBreakerTriggered: false,
      recommendedChunks,
      reasonCode:
        ltvCapUsdc < risk.minLoanUsdc
          ? "COLLATERAL_TOO_SMALL"
          : attackCapUsdc < risk.minLoanUsdc
            ? "CHEAP_TO_FAKE"
          : remainingCapacityUsdc < risk.minLoanUsdc && capacityUsdc >= risk.minLoanUsdc
            ? "MARKET_EXPOSURE_FULL"
            : "INSUFFICIENT_LIQUIDATION_CAPACITY",
    };
  }

  if (requestedUsdc <= maxLoanUsdc) {
    return {
      marketKey,
      collateralSymbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd,
      oracleValueUsdc,
      exitQuote,
      collateralValueUsdc,
      haircutBps,
      spotDivergenceBps,
      effectiveLtvBps,
      liquidationCapacityUsdc: capacityUsdc,
      maxLoanUsdc,
      approvedUsdc: roundUsd(requestedUsdc),
      action: "APPROVE",
      manipulationFlagged: false,
      circuitBreakerTriggered: false,
      recommendedChunks,
      reasonCode: "APPROVED_AT_REQUESTED_SIZE",
    };
  }

  const bindingConstraint =
    attackCapUsdc < ltvCapUsdc && attackCapUsdc < remainingCapacityUsdc && attackCapUsdc < risk.hardCapUsdc
      ? "DOWNSIZED_BY_ATTACK_COST"
      : remainingCapacityUsdc <= ltvCapUsdc && remainingCapacityUsdc <= risk.hardCapUsdc
      ? remainingCapacityUsdc < capacityUsdc
        ? "DOWNSIZED_BY_MARKET_EXPOSURE"
        : "DOWNSIZED_BY_LIQUIDATION_CAPACITY"
      : risk.hardCapUsdc < ltvCapUsdc
        ? "DOWNSIZED_BY_MARKET_HARD_CAP"
        : "DOWNSIZED_BY_EXIT_VALUATION_LTV";

  return {
    marketKey,
    collateralSymbol,
    collateralAmount,
    requestedUsdc,
    oraclePriceUsd,
    oracleValueUsdc,
    exitQuote,
    collateralValueUsdc,
    haircutBps,
    spotDivergenceBps,
    effectiveLtvBps,
    liquidationCapacityUsdc: capacityUsdc,
    maxLoanUsdc,
    approvedUsdc: maxLoanUsdc,
    action: "DOWNSIZE_APPROVE",
    manipulationFlagged: false,
    circuitBreakerTriggered: false,
    recommendedChunks,
    reasonCode: bindingConstraint,
  };
}
