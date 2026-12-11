import { describe, expect, it } from "vitest";
import { verifyAndClampStrategy } from "../src/adapters/strategyAgent.js";
import { evaluateLoanRequest } from "../src/math/valuation.js";

function makeAmmCurve(spotPriceUsd: number, reserveUsdc: number) {
  return (size: number) => {
    if (size <= 0) return 0;
    const dx = size * spotPriceUsd;
    return (reserveUsdc * dx) / (reserveUsdc + dx);
  };
}

const DEFAULT_RISK = {
  maxDivergenceBps: 1500,
  maxSlippageBps: 300,
  baseLtvBps: 7000,
  minLtvBps: 3500,
  liquidationThresholdBps: 8200,
  hardCapUsdc: 500,
  minLoanUsdc: 5,
};

const BEARISH_TELEMETRY = {
  orderbookId: "JITOSOL-USDC",
  bidDepthUsdc: 1200,
  askDepthUsdc: 4800,
  bidAskSkew: -0.6,
  spreadBps: 140,
  recentTradeCount: 42,
  recentVolumeUsdc: 9500,
};

describe("Colending AI Strategy Agent + Deterministic Safety Guardrail", () => {
  it("allows AI agent to proactively tighten LTV & downsize within safe bounds on negative orderbook skew", () => {
    const det = evaluateLoanRequest({
      marketKey: "jitosol",
      collateralSymbol: "jitoSOL",
      collateralAmount: 2000,
      requestedUsdc: 120,
      oraclePriceUsd: 0.118,
      marketPaused: false,
      risk: DEFAULT_RISK,
      quoteV2AtSize: makeAmmCurve(0.116, 40_000),
      v3Bids: [{ priceUsd: 0.1155, sizeTokens: 2000 }],
    });

    const verified = verifyAndClampStrategy(
      {
        strategyAction: "PROACTIVE_TIGHTEN_LTV",
        proposedLtvBps: 5000, // Tighter than deterministic ~67%
        proposedApprovedUsdc: 105,
        exitVenuePreference: "combined",
        preemptiveUnwindPct: 0,
        reasoning:
          "V3 orderbook skew is -0.60 with 140 bps spread; tightening LTV to 50% and downsizing to $105 USDC.",
      },
      {
        deterministic: det,
        telemetry: BEARISH_TELEMETRY,
        v2DepthUsdc: 40_000,
        activeOpenDebtUsdc: 200,
        minLtvBps: 3500,
      },
      "gemini:gemini-2.5-flash"
    );

    expect(verified.clampedByGuardrail).toBe(false);
    expect(verified.strategyAction).toBe("PROACTIVE_TIGHTEN_LTV");
    expect(verified.proposedLtvBps).toBe(5000);
    expect(verified.proposedApprovedUsdc).toBe(105);
  });

  it("clamps unsafe AI proposal that tries to exceed deterministic LTV or liquidation capacity", () => {
    const det = evaluateLoanRequest({
      marketKey: "jitosol",
      collateralSymbol: "jitoSOL",
      collateralAmount: 2000,
      requestedUsdc: 140,
      oraclePriceUsd: 0.118,
      marketPaused: false,
      risk: DEFAULT_RISK,
      quoteV2AtSize: makeAmmCurve(0.116, 40_000),
      v3Bids: [],
    });

    const verified = verifyAndClampStrategy(
      {
        strategyAction: "APPROVE",
        proposedLtvBps: 9000, // Unsafe 90% LTV!
        proposedApprovedUsdc: 250, // Above requested & deterministic max!
        exitVenuePreference: "jupiter",
        preemptiveUnwindPct: 0,
        reasoning: "Overly aggressive proposal.",
      },
      {
        deterministic: det,
        telemetry: BEARISH_TELEMETRY,
        v2DepthUsdc: 40_000,
        activeOpenDebtUsdc: 0,
        minLtvBps: 3500,
      },
      "gemini:gemini-2.5-flash"
    );

    expect(verified.clampedByGuardrail).toBe(true);
    expect(verified.proposedLtvBps).toBeLessThanOrEqual(det.effectiveLtvBps);
    expect(verified.proposedApprovedUsdc).toBeLessThanOrEqual(det.maxLoanUsdc);
  });

  it("blocks July 11, 2026 Bonzo-style ORCA 1e30 oracle exploit even if AI erroneously tries to approve", () => {
    // 250 ORCA (~$3 real exit liquidity) with oracle spiked to 1e22 USD per ORCA (1e30 E8)
    const det = evaluateLoanRequest({
      marketKey: "orca",
      collateralSymbol: "ORCA",
      collateralAmount: 250,
      requestedUsdc: 500,
      oraclePriceUsd: 1e22,
      marketPaused: false,
      risk: DEFAULT_RISK,
      quoteV2AtSize: makeAmmCurve(0.012, 15_000),
      v3Bids: [],
    });

    expect(det.manipulationFlagged).toBe(true);
    expect(det.circuitBreakerTriggered).toBe(true);
    expect(det.exitQuote.bestExitUsdc).toBeCloseTo(3.0, 1);

    const verified = verifyAndClampStrategy(
      {
        strategyAction: "APPROVE",
        proposedLtvBps: 7000,
        proposedApprovedUsdc: 500,
        exitVenuePreference: "jupiter",
        preemptiveUnwindPct: 0,
        reasoning: "Hallucinated approval.",
      },
      {
        deterministic: det,
        telemetry: BEARISH_TELEMETRY,
        v2DepthUsdc: 15_000,
        activeOpenDebtUsdc: 0,
        minLtvBps: 3500,
      },
      "gemini:gemini-2.5-flash"
    );

    expect(verified.clampedByGuardrail).toBe(true);
    expect(verified.strategyAction).toBe("CIRCUIT_BREAKER_PAUSE");
    expect(verified.proposedApprovedUsdc).toBe(0);
    expect(verified.proposedLtvBps).toBe(0);
  });
});
