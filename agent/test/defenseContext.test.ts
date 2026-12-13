import { describe, expect, it } from "vitest";
import { LiveMarketState } from "../src/adapters/marketData.js";
import { assessDefense, HoldPolicy } from "../src/loops/defenseContext.js";

const policy: HoldPolicy = { maxHoldMinutes: 30, holdMinCexHealth: 1.05, minPoolDiscountBps: 1500, maxSlippageBps: 300 };
const loan = { loanId: 1, collateralAmount: 10, totalDebtUsdc: 391.65 };

/** SOL at $57.60 on the exchanges, with the pool paying `poolFactor` of that. */
function stateAt(poolFactor: number): LiveMarketState {
  return {
    def: { key: "sol", symbol: "SOL", liquidationThresholdBps: 8500 },
    oraclePriceUsd: 57.6,
    oracleSource: "Coinbase",
    oracleReplayActive: false,
    quoteV2AtSize: (size: number) => size * 57.6 * poolFactor,
    v3Bids: [],
    v2RouteDescription: "Jupiter",
    v3Telemetry: { orderbookId: null, bidDepthUsdc: 0, askDepthUsdc: 0, bidAskSkew: 0, spreadBps: 0, recentTradeCount: 0, recentVolumeUsdc: 0 },
    quoteSamples: [],
  } as unknown as LiveMarketState;
}

describe("defense facts about the pool / exchange gap", () => {
  it("never claims agreement when the pool is well below the exchanges but under the limit", () => {
    const { ctx } = assessDefense(stateAt(0.88), loan, policy);
    const text = ctx.facts.join(" ");
    expect(ctx.holdAllowed).toBe(false);
    expect(text).toContain("The pool is 12.0% below the exchange price.");
    expect(ctx.holdReason).toBe("Pool is 12.0% below the exchanges, less than the 15% gap the rulebook requires before a hold.");
    expect(text).not.toMatch(/agree|looks real/i);
  });

  it("says the pool is not below the exchanges when the prices match", () => {
    const { ctx } = assessDefense(stateAt(1), loan, policy);
    expect(ctx.holdAllowed).toBe(false);
    expect(ctx.holdReason).toMatch(/not meaningfully below/);
  });

  it("still allows a hold past the limit when the exchange health is safe", () => {
    const { ctx } = assessDefense(stateAt(0.8), loan, policy);
    expect(ctx.holdAllowed).toBe(true);
    expect(ctx.holdReason).toContain("Pool is 20.0% below the exchanges");
  });
});
