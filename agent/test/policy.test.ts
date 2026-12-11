import { describe, expect, it } from "vitest";
import {
  computeCreditTier,
  CREDIT_TIER_LTV_ADJUST_BPS,
  DEFAULT_POLICY,
  DEFAULT_POLICY_VALUES,
  mergePolicyOverEnv,
  parseRecentOutcomes,
  policyFromAccount,
  policyParams,
  recentFromAccount,
} from "../src/adapters/policy.js";

describe("policy", () => {
  it("round-trips the on-chain Policy account integers", () => {
    const params = policyParams(DEFAULT_POLICY_VALUES);
    expect(params.minOpeningHealthBps).toBe(12500);
    expect(params.perLoanCapUsdc).toBe(500_000_000);
    const p = policyFromAccount({ ...params, perLoanCapUsdc: { toString: () => String(params.perLoanCapUsdc) }, text: "" });
    for (const [k, v] of Object.entries(DEFAULT_POLICY_VALUES)) expect(p[k as keyof typeof p]).toBeCloseTo(v as number, 9);
    expect(p.source).toBe("chain");
    expect(p.policyText).toBe(DEFAULT_POLICY.policyText);
  });

  it("env overrides only built in defaults, never on-chain values", () => {
    expect(mergePolicyOverEnv(DEFAULT_POLICY, { maxDivergenceBps: 900 }).maxDivergenceBps).toBe(900);
    const fromChain = { ...DEFAULT_POLICY, source: "chain" as const };
    expect(mergePolicyOverEnv(fromChain, { maxDivergenceBps: 900 }).maxDivergenceBps).toBe(1500);
  });

  it("credit tiers", () => {
    expect(computeCreditTier(0, 0, [])).toBe("new");
    expect(computeCreditTier(1, 0, ["R"])).toBe("good");
    expect(computeCreditTier(3, 0, ["R", "R", "R"])).toBe("strong");
    expect(computeCreditTier(5, 1, ["L", "R", "R"])).toBe("impaired");
    expect(computeCreditTier(5, 1, ["R", "R", "R"])).toBe("good");
    expect(parseRecentOutcomes("R,L,R,R")).toEqual(["L", "R", "R"]);
    expect(CREDIT_TIER_LTV_ADJUST_BPS).toEqual({ strong: 300, good: 150, new: 0, impaired: -1500 });
  });

  it("reads recent outcomes from the credit account", () => {
    expect(recentFromAccount([0, 1, 2])).toEqual(["R", "L"]);
    expect(computeCreditTier(2, 1, recentFromAccount([1, 1, 2]))).toBe("impaired");
  });
});
