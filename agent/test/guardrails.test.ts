import { describe, expect, it } from "vitest";
import {
  buildUnderwriteFacts,
  checkedReasoning,
  clampDefenseDecision,
  verifyAndClampStrategy,
} from "../src/adapters/strategyAgent.js";
import { evaluateLoanRequest } from "../src/math/valuation.js";

function makeAmmCurve(spotPriceUsd: number, reserveUsdc: number) {
  return (size: number) => {
    if (size <= 0) return 0;
    const dx = size * spotPriceUsd;
    return (reserveUsdc * dx) / (reserveUsdc + dx);
  };
}

const RISK = {
  maxDivergenceBps: 1500,
  maxSlippageBps: 300,
  baseLtvBps: 7000,
  minLtvBps: 3500,
  liquidationThresholdBps: 8200,
  hardCapUsdc: 500,
  minLoanUsdc: 5,
};

const TELEMETRY = {
  orderbookId: "JITOSOL-USDC",
  bidDepthUsdc: 1200,
  askDepthUsdc: 4800,
  bidAskSkew: -0.6,
  spreadBps: 140,
  recentTradeCount: 42,
  recentVolumeUsdc: 9500,
};

describe("two-sided manipulation guard", () => {
  it("pauses when the pool is pumped far above an independent oracle", () => {
    const d = evaluateLoanRequest({
      marketKey: "orca",
      collateralSymbol: "ORCA",
      collateralAmount: 10_000,
      requestedUsdc: 50,
      oraclePriceUsd: 0.0074,
      marketPaused: false,
      risk: RISK,
      quoteV2AtSize: (s: number) => s * 0.02,
      v3Bids: [],
    });
    expect(d.manipulationFlagged).toBe(true);
    expect(d.circuitBreakerTriggered).toBe(true);
    expect(d.approvedUsdc).toBe(0);
  });
});

describe("AI reasoning is checked against computed numbers", () => {
  const det = evaluateLoanRequest({
    marketKey: "jitosol",
    collateralSymbol: "jitoSOL",
    collateralAmount: 2000,
    requestedUsdc: 120,
    oraclePriceUsd: 0.118,
    marketPaused: false,
    risk: RISK,
    quoteV2AtSize: makeAmmCurve(0.116, 40_000),
    v3Bids: [],
  });
  const final = verifyAndClampStrategy(
    {
      strategyAction: "APPROVE",
      proposedLtvBps: det.effectiveLtvBps,
      proposedApprovedUsdc: det.approvedUsdc,
      exitVenuePreference: "combined",
      preemptiveUnwindPct: 0,
      reasoning: "",
    },
    { deterministic: det, telemetry: TELEMETRY, v2DepthUsdc: 40_000, activeOpenDebtUsdc: 0, minLtvBps: 3500 },
    "test"
  );
  const facts = buildUnderwriteFacts(det);

  it("replaces reasoning that quotes numbers the code never computed", () => {
    const out = checkedReasoning("Oracle value of $999.99 exceeds the max by 31%.", facts, det, final);
    expect(out).not.toContain("999.99");
    expect(out).toContain(`$${det.exitQuote.bestExitUsdc.toFixed(2)}`);
  });

  it("keeps reasoning whose numbers all come from the facts", () => {
    const good = `Requested $${det.requestedUsdc.toFixed(2)} on a thin book.`;
    expect(checkedReasoning(good, facts, det, final)).toBe(good);
  });
});

describe("defense decision guardrails", () => {
  const ctx = {
    loanId: 7,
    symbol: "jitoSOL",
    health: 0.9,
    warningHealth: 1.15,
    collateralAmount: 1000,
    debtUsdc: 80,
    exitValueUsdc: 88,
    minChunks: 3,
    facts: [],
    quoteLadder: [],
    telemetry: TELEMETRY,
  };

  it("forces a chunked liquidation below health 1 even if the model says HOLD", () => {
    const d = clampDefenseDecision({ action: "HOLD", reasoning: "wait" }, ctx, "test");
    expect(d.action).toBe("CHUNKED_LIQUIDATION");
    expect(d.sellTokens).toBe(1000);
    expect(d.chunkCount).toBeGreaterThanOrEqual(3);
    expect(d.clampedByGuardrail).toBe(true);
  });

  it("caps an early partial unwind at 50% in the warning band", () => {
    const d = clampDefenseDecision({ action: "PARTIAL_UNWIND", unwindPct: 80 }, { ...ctx, health: 1.08 }, "test");
    expect(d.action).toBe("PARTIAL_UNWIND");
    expect(d.sellTokens).toBe(500);
  });

  it("lets the model hold in the warning band", () => {
    const d = clampDefenseDecision({ action: "HOLD" }, { ...ctx, health: 1.1 }, "test");
    expect(d.action).toBe("HOLD");
    expect(d.sellTokens).toBe(0);
  });
});

describe("opening health, exposure and reason codes", () => {
  const ORCA_RISK = { ...RISK, liquidationThresholdBps: 7800 };
  const deepPool = (price: number) => (s: number) => s * price;

  it("never approves a loan that would open inside the defense warning band", () => {
    const d = evaluateLoanRequest({
      marketKey: "orca",
      collateralSymbol: "ORCA",
      collateralAmount: 50_000,
      requestedUsdc: 500,
      oraclePriceUsd: 0.0076,
      marketPaused: false,
      risk: ORCA_RISK,
      quoteV2AtSize: deepPool(0.0076),
      v3Bids: [],
    });
    const openingHealth = (d.collateralValueUsdc * 0.78) / d.approvedUsdc;
    expect(openingHealth).toBeGreaterThanOrEqual(1.25);
  });

  it("shares slippage capacity across every open loan in the market", () => {
    const thin = makeAmmCurve(0.0076, 2_000);
    const base = {
      marketKey: "orca" as const,
      collateralSymbol: "ORCA",
      collateralAmount: 20_000,
      requestedUsdc: 100,
      oraclePriceUsd: 0.0076,
      marketPaused: false,
      risk: ORCA_RISK,
      quoteV2AtSize: thin,
      v3Bids: [],
    };
    const empty = evaluateLoanRequest(base);
    const full = evaluateLoanRequest({ ...base, marketOpenDebtUsdc: empty.liquidationCapacityUsdc });
    expect(full.approvedUsdc).toBe(0);
    expect(full.reasonCode).toBe("MARKET_EXPOSURE_FULL");
  });

  it("says the collateral is too small when that is the real reason", () => {
    const d = evaluateLoanRequest({
      marketKey: "orca",
      collateralSymbol: "ORCA",
      collateralAmount: 250,
      requestedUsdc: 500,
      oraclePriceUsd: 0.0076,
      marketPaused: false,
      risk: ORCA_RISK,
      quoteV2AtSize: deepPool(0.0076),
      v3Bids: [],
    });
    expect(d.reasonCode).toBe("COLLATERAL_TOO_SMALL");
  });

  it("never lets the 8 chunk limit push a chunk past the slippage cap", () => {
    const d = clampDefenseDecision(
      { action: "CHUNKED_LIQUIDATION", chunkCount: 3 },
      {
        loanId: 9,
        symbol: "ORCA",
        health: 0.95,
        warningHealth: 1.15,
        collateralAmount: 120_000,
        debtUsdc: 600,
        exitValueUsdc: 700,
        minChunks: 12,
        facts: [],
        quoteLadder: [],
        telemetry: TELEMETRY,
      },
      "test"
    );
    expect(d.chunkCount).toBeGreaterThanOrEqual(12);
  });
});

describe("safe default when the model is unavailable", () => {
  const base = {
    loanId: 11,
    symbol: "ORCA",
    health: 0.69,
    warningHealth: 1.15,
    collateralAmount: 50_000,
    debtUsdc: 246,
    exitValueUsdc: 217,
    minChunks: 2,
    facts: ["Exit health 0.690.", "Exchange health 1.250."],
    quoteLadder: [],
    telemetry: TELEMETRY,
  };

  it("holds through a suspected dump when the rulebook permits it, even with no model answer", () => {
    const d = clampDefenseDecision({}, { ...base, holdAllowed: true, holdReason: "Pool is 45.0% below the exchanges." }, "rules-only (AI unavailable)");
    expect(d.action).toBe("HOLD");
    expect(d.sellTokens).toBe(0);
  });

  it("still liquidates with no model answer when the rulebook does not permit a hold", () => {
    const d = clampDefenseDecision({}, { ...base, holdAllowed: false }, "rules-only (AI unavailable)");
    expect(d.action).toBe("CHUNKED_LIQUIDATION");
  });

  it("lets the model choose to liquidate even when a hold is permitted", () => {
    const d = clampDefenseDecision({ action: "CHUNKED_LIQUIDATION", chunkCount: 3, verdict: "REAL_MOVE" }, { ...base, holdAllowed: true }, "test");
    expect(d.action).toBe("CHUNKED_LIQUIDATION");
    expect(d.verdict).toBe("REAL_MOVE");
  });

  it("rewrites defense reasoning that invents numbers", () => {
    const d = clampDefenseDecision({ action: "HOLD", reasoning: "Pool is 99.9% below, worth $500000000." }, { ...base, holdAllowed: true }, "test");
    expect(d.reasoning).not.toContain("500000000");
  });
});
