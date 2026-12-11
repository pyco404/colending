import { describe, expect, it } from "vitest";
import {
  computeExitHealthFactor,
  computeExitQuote,
  computeLiquidationCapacityUsdc,
  evaluateLoanRequest,
  OrderbookLevel,
  planLiquidationChunks,
  walkOrderbookBids,
} from "../src/math/valuation.js";

function makeAmmCurve(spotPriceUsd: number, reserveUsdc: number, feeBps = 15) {
  return (size: number) => {
    if (size <= 0) return 0;
    const dx = size * spotPriceUsd * (1 - feeBps / 10_000);
    return (reserveUsdc * dx) / (reserveUsdc + dx);
  };
}

const DEFAULT_RISK = {
  maxDivergenceBps: 1500, // 15%
  maxSlippageBps: 300, // 3%
  baseLtvBps: 7000, // 70%
  minLtvBps: 3500, // 35%
  liquidationThresholdBps: 8200,
  hardCapUsdc: 500,
  minLoanUsdc: 5,
};

describe("Colending Deterministic Valuation Engine", () => {
  it("walks V3 order book bids from highest price downward", () => {
    const bids: OrderbookLevel[] = [
      { priceUsd: 0.095, sizeTokens: 500 },
      { priceUsd: 0.1, sizeTokens: 400 },
      { priceUsd: 0.09, sizeTokens: 1000 },
    ];
    const res = walkOrderbookBids(bids, 600);
    expect(res.filledTokens).toBe(600);
    expect(res.remainingTokens).toBe(0);
    // 400 * 0.10 + 200 * 0.095 = 40 + 19 = 59
    expect(res.proceedsUsdc).toBeCloseTo(59, 4);
  });

  it("values collateral at min(oracle, exit) and approves safe loan at requested size", () => {
    const quoteV2 = makeAmmCurve(0.116, 40_000);
    const v3Bids: OrderbookLevel[] = [
      { priceUsd: 0.1155, sizeTokens: 2000 },
      { priceUsd: 0.114, sizeTokens: 3000 },
    ];

    const decision = evaluateLoanRequest({
      marketKey: "jitosol",
      collateralSymbol: "jitoSOL",
      collateralAmount: 1000,
      requestedUsdc: 60,
      oraclePriceUsd: 0.118,
      marketPaused: false,
      risk: DEFAULT_RISK,
      quoteV2AtSize: quoteV2,
      v3Bids,
    });

    expect(decision.action).toBe("APPROVE");
    expect(decision.approvedUsdc).toBe(60);
    expect(decision.collateralValueUsdc).toBeLessThanOrEqual(decision.oracleValueUsdc);
    expect(decision.collateralValueUsdc).toBeLessThanOrEqual(decision.exitQuote.bestExitUsdc);
    expect(decision.manipulationFlagged).toBe(false);
    expect(decision.haircutBps).toBeGreaterThan(0);
  });

  it("downsizes loan when requested USDC exceeds liquidation capacity on thin pool", () => {
    // Very shallow $1,500 AMM pool -> 3% slippage cap yields low liquidation capacity
    const thinV2 = makeAmmCurve(0.1, 1_500);
    const decision = evaluateLoanRequest({
      marketKey: "jitosol",
      collateralSymbol: "jitoSOL",
      collateralAmount: 3000, // $300 oracle value
      requestedUsdc: 180,
      oraclePriceUsd: 0.1,
      marketPaused: false,
      risk: DEFAULT_RISK,
      quoteV2AtSize: thinV2,
      v3Bids: [],
    });

    expect(decision.action).toBe("DOWNSIZE_APPROVE");
    expect(decision.approvedUsdc).toBeLessThan(180);
    expect(decision.approvedUsdc).toBeLessThanOrEqual(decision.liquidationCapacityUsdc);
    expect(decision.reasonCode).toBe("DOWNSIZED_BY_LIQUIDATION_CAPACITY");
  });

  it("refuses Bonzo-style fake oracle price spike and trips circuit breaker", () => {
    const realV2 = makeAmmCurve(0.1, 25_000);
    const decision = evaluateLoanRequest({
      marketKey: "jitosol",
      collateralSymbol: "jitoSOL",
      collateralAmount: 2000,
      requestedUsdc: 500,
      oraclePriceUsd: 0.5, // 5x fake oracle price ($1,000 reported vs ~$200 real exit)
      marketPaused: false,
      risk: DEFAULT_RISK,
      quoteV2AtSize: realV2,
      v3Bids: [{ priceUsd: 0.099, sizeTokens: 1000 }],
    });

    expect(decision.action).toBe("REJECT");
    expect(decision.approvedUsdc).toBe(0);
    expect(decision.manipulationFlagged).toBe(true);
    expect(decision.circuitBreakerTriggered).toBe(true);
    expect(decision.haircutBps).toBeGreaterThan(7500);
    expect(decision.reasonCode).toContain("ORACLE_EXIT_DIVERGENCE");
  });

  it("rejects requests when market is already paused", () => {
    const decision = evaluateLoanRequest({
      marketKey: "jitosol",
      collateralSymbol: "jitoSOL",
      collateralAmount: 1000,
      requestedUsdc: 50,
      oraclePriceUsd: 0.1,
      marketPaused: true,
      risk: DEFAULT_RISK,
      quoteV2AtSize: makeAmmCurve(0.1, 20_000),
      v3Bids: [],
    });

    expect(decision.action).toBe("REJECT");
    expect(decision.reasonCode).toBe("MARKET_PAUSED");
  });

  it("computes bounded liquidation capacity and splits oversized positions into chunks", () => {
    const curve = makeAmmCurve(0.1, 10_000);
    const cap = computeLiquidationCapacityUsdc(curve, [], 300, 1000);
    expect(cap.capacityUsdc).toBeGreaterThan(200);
    expect(cap.capacityUsdc).toBeLessThan(400);

    const chunks = planLiquidationChunks(12_000, cap.maxCollateralTokens);
    expect(chunks.length).toBeGreaterThan(1);
    const total = chunks.reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(12_000, 1);
  });

  it("flags exit-based health factor below 1.0 when liquidity drains", () => {
    const healthy = computeExitHealthFactor(200, 120, 8200);
    expect(healthy).toBeGreaterThan(1.0);

    const underwater = computeExitHealthFactor(130, 120, 8200);
    expect(underwater).toBeLessThan(1.0);

    const q = computeExitQuote(makeAmmCurve(0.06, 2_000), [], 2000);
    expect(q.bestExitUsdc).toBeLessThan(120);
  });
});
