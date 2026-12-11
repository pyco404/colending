import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import { STRATEGY_OUTPUT_SCHEMA, type AnthropicMessagesClient } from "../src/adapters/anthropic.js";
import { StrategyAgent, type DefenseContext, type StrategyContext } from "../src/adapters/strategyAgent.js";
import type { AgentConfig } from "../src/config/env.js";
import { evaluateLoanRequest } from "../src/math/valuation.js";

// No real key and no fallback provider keys: only the mocked Claude client can answer.
const CONFIG = {
  anthropicApiKey: "",
  anthropicModel: "claude-sonnet-5-5",
  llmProvider: "glm",
  glmApiKey: "",
  geminiApiKey: "",
  openaiApiKey: "",
} as unknown as AgentConfig;

function makeAmmCurve(spotPriceUsd: number, reserveUsdc: number) {
  return (size: number) => {
    if (size <= 0) return 0;
    const dx = size * spotPriceUsd;
    return (reserveUsdc * dx) / (reserveUsdc + dx);
  };
}

const TELEMETRY = {
  orderbookId: "JITOSOL-USDC",
  bidDepthUsdc: 1200,
  askDepthUsdc: 4800,
  bidAskSkew: -0.6,
  spreadBps: 140,
  recentTradeCount: 42,
  recentVolumeUsdc: 9500,
};

function strategyContext(): StrategyContext {
  const deterministic = evaluateLoanRequest({
    marketKey: "jitosol",
    collateralSymbol: "jitoSOL",
    collateralAmount: 2000,
    requestedUsdc: 120,
    oraclePriceUsd: 0.118,
    marketPaused: false,
    risk: {
      maxDivergenceBps: 1500,
      maxSlippageBps: 300,
      baseLtvBps: 7000,
      minLtvBps: 3500,
      liquidationThresholdBps: 8200,
      hardCapUsdc: 500,
      minLoanUsdc: 5,
    },
    quoteV2AtSize: makeAmmCurve(0.116, 40_000),
    v3Bids: [{ priceUsd: 0.1155, sizeTokens: 2000 }],
  });
  return { deterministic, telemetry: TELEMETRY, v2DepthUsdc: 40_000, activeOpenDebtUsdc: 200, minLtvBps: 3500 };
}

function defenseContext(): DefenseContext {
  return {
    loanId: 1,
    symbol: "jitoSOL",
    health: 0.92,
    warningHealth: 1.15,
    collateralAmount: 2000,
    debtUsdc: 150,
    exitValueUsdc: 168,
    minChunks: 2,
    facts: ["exit health is 0.92"],
    quoteLadder: [{ size: 1000, usdcOut: 85 }],
    telemetry: TELEMETRY,
  };
}

function textMessage(text: string, stop_reason = "end_turn") {
  return { content: [{ type: "text", text }], stop_reason, stop_details: null };
}

function mockClient(create: (...args: unknown[]) => Promise<unknown>) {
  const fn = vi.fn(create);
  return { client: { beta: { messages: { create: fn } } } as unknown as AnthropicMessagesClient, create: fn };
}

describe("Claude strategy provider", () => {
  it("uses a valid structured answer, and the rules still bound it", async () => {
    const ctx = strategyContext();
    const { client, create } = mockClient(async () =>
      textMessage(
        JSON.stringify({
          strategyAction: "PROACTIVE_TIGHTEN_LTV",
          // Asks for more than the rules allow: must be shrunk back.
          proposedLtvBps: 9500,
          proposedApprovedUsdc: 10_000,
          reasoning: "The order book leans to sellers and the spread is wide, so the loan is kept smaller.",
        })
      )
    );
    const agent = new StrategyAgent(CONFIG, client);
    expect(agent.modelName()).toBe("anthropic:claude-sonnet-5-5");

    const out = await agent.decideStrategy(ctx);

    expect(out.modelUsed).toBe("anthropic:claude-sonnet-5-5");
    expect(out.clampedByGuardrail).toBe(true);
    expect(out.proposedLtvBps).toBeLessThanOrEqual(ctx.deterministic.effectiveLtvBps);
    expect(out.proposedApprovedUsdc).toBeLessThanOrEqual(ctx.deterministic.approvedUsdc);

    // The request asks for JSON matching the strategy schema.
    const body = create.mock.calls[0][0] as Record<string, any>;
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.output_config.format).toEqual({ type: "json_schema", schema: STRATEGY_OUTPUT_SCHEMA });
    expect(body.messages[0].content).toContain("outputSchema");
  });

  it("replaces a rationale that quotes numbers the code did not compute", async () => {
    const { client } = mockClient(async () =>
      textMessage(
        JSON.stringify({
          strategyAction: "APPROVE",
          proposedLtvBps: 3500,
          proposedApprovedUsdc: 5,
          reasoning: "Collateral is worth $987,654 and slippage is 0.01%.",
        })
      )
    );
    const out = await new StrategyAgent(CONFIG, client).decideStrategy(strategyContext());
    expect(out.modelUsed).toBe("anthropic:claude-sonnet-5-5");
    expect(out.reasoning).not.toContain("987,654");
  });

  it("falls back to the fixed rules on malformed JSON", async () => {
    const ctx = strategyContext();
    const { client } = mockClient(async () => textMessage("{ not json"));
    const out = await new StrategyAgent(CONFIG, client).decideStrategy(ctx);
    expect(out.modelUsed).toBe("rules-only (AI unavailable)");
    expect(out.proposedApprovedUsdc).toBeLessThanOrEqual(ctx.deterministic.approvedUsdc);
  });

  it("falls back to the fixed rules on a payload missing required fields", async () => {
    const { client } = mockClient(async () => textMessage(JSON.stringify({ proposedLtvBps: 4000 })));
    const out = await new StrategyAgent(CONFIG, client).decideStrategy(strategyContext());
    expect(out.modelUsed).toBe("rules-only (AI unavailable)");
  });

  it("falls back to the fixed rules on a timeout", async () => {
    const { client } = mockClient(async () => {
      throw new Anthropic.APIConnectionTimeoutError();
    });
    const out = await new StrategyAgent(CONFIG, client).decideStrategy(strategyContext());
    expect(out.modelUsed).toBe("rules-only (AI unavailable)");
  });

  it("falls back to the fixed rules on a refusal", async () => {
    const { client } = mockClient(async () => textMessage("", "refusal"));
    const out = await new StrategyAgent(CONFIG, client).decideStrategy(strategyContext());
    expect(out.modelUsed).toBe("rules-only (AI unavailable)");
  });

  it("defense: a valid answer is used; a timeout forces liquidation by the rules", async () => {
    const ok = mockClient(async () =>
      textMessage(
        JSON.stringify({
          verdict: "REAL_MOVE",
          action: "CHUNKED_LIQUIDATION",
          unwindPct: 0,
          chunkCount: 3,
          reasoning: "The exchanges agree with the pools. The loan is sold in chunks.",
        })
      )
    );
    const used = await new StrategyAgent(CONFIG, ok.client).decideDefense(defenseContext());
    expect(used.modelUsed).toBe("anthropic:claude-sonnet-5-5");
    expect(used.action).toBe("CHUNKED_LIQUIDATION");

    const slow = mockClient(async () => {
      throw new Anthropic.APIConnectionTimeoutError();
    });
    const rules = await new StrategyAgent(CONFIG, slow.client).decideDefense(defenseContext());
    expect(rules.modelUsed).toBe("rules-only (AI unavailable)");
    expect(rules.action).toBe("CHUNKED_LIQUIDATION");
  });

  it("is rules-only with no key and no client", () => {
    expect(new StrategyAgent(CONFIG).modelName()).toBe("rules-only");
  });
});
