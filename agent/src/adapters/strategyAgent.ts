import {
  AnthropicMessagesClient,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_MODEL,
  DEFENSE_OUTPUT_SCHEMA,
  OutputSchema,
  STRATEGY_OUTPUT_SCHEMA,
} from "./anthropic.js";
import {
  AgentStrategyAction,
  AgentStrategyProposal,
  OrderbookTelemetry,
  ValuationDecision,
} from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";

export interface StrategyContext {
  deterministic: ValuationDecision;
  telemetry: OrderbookTelemetry;
  v2DepthUsdc: number;
  activeOpenDebtUsdc: number;
  minLtvBps: number;
}

export interface RawAiStrategyOutput {
  strategyAction: AgentStrategyAction;
  proposedLtvBps: number;
  proposedApprovedUsdc: number;
  exitVenuePreference: "jupiter" | "orderbook" | "combined";
  preemptiveUnwindPct: number;
  reasoning: string;
}

/**
 * Deterministic Safety Invariant Verifier.
 * The AI Strategy Agent has genuine decision authority (tightening LTV proactively on
 * bearish orderbook skew, downsizing on high trade velocity, choosing exit venue split,
 * recommending preemptive unwinds), but CANNOT EVER breach the deterministic safety envelope.
 */
export function verifyAndClampStrategy(
  raw: RawAiStrategyOutput,
  ctx: StrategyContext,
  modelUsed: string
): AgentStrategyProposal {
  const d = ctx.deterministic;

  // Hard Invariant 1: Manipulation guard is non-negotiable
  if (d.manipulationFlagged || d.circuitBreakerTriggered) {
    const overridden = raw.strategyAction !== "CIRCUIT_BREAKER_PAUSE" || raw.proposedApprovedUsdc > 0;
    return {
      strategyAction: "CIRCUIT_BREAKER_PAUSE",
      proposedLtvBps: 0,
      proposedApprovedUsdc: 0,
      exitVenuePreference: d.exitQuote.venue,
      preemptiveUnwindPct: 0,
      reasoning: raw.reasoning,
      modelUsed,
      clampedByGuardrail: overridden,
      guardrailNote: overridden
        ? "Guardrail enforced mandatory CIRCUIT_BREAKER_PAUSE due to oracle-vs-exit spot divergence."
        : undefined,
    };
  }

  // Hard Invariant 2: Market paused or zero safe capacity cannot be overridden
  if (d.action === "REJECT" || d.maxLoanUsdc <= 0) {
    const overridden = raw.proposedApprovedUsdc > 0;
    return {
      strategyAction: "REJECT",
      proposedLtvBps: 0,
      proposedApprovedUsdc: 0,
      exitVenuePreference: d.exitQuote.venue,
      preemptiveUnwindPct: 0,
      reasoning: raw.reasoning,
      modelUsed,
      clampedByGuardrail: overridden,
      guardrailNote: overridden
        ? `Guardrail enforced REJECT (${d.reasonCode}).`
        : undefined,
    };
  }

  let clamped = false;
  const notes: string[] = [];

  // Hard Invariant 3: AI may tighten LTV below deterministic ceiling, never loosen above it
  let safeLtvBps = Math.round(raw.proposedLtvBps);
  if (!Number.isFinite(safeLtvBps) || safeLtvBps > d.effectiveLtvBps) {
    safeLtvBps = d.effectiveLtvBps;
    clamped = true;
    notes.push(`LTV clamped to deterministic ceiling ${(d.effectiveLtvBps / 100).toFixed(1)}%`);
  }
  if (safeLtvBps < 0) safeLtvBps = 0;

  // Compute AI's LTV-bounded max loan, then clamp against deterministic maxLoanUsdc & requestedUsdc
  const aiLtvLoanCeiling = Math.round(((d.collateralValueUsdc * safeLtvBps) / 10_000) * 1e6) / 1e6;
  const absoluteCeiling = Math.min(d.maxLoanUsdc, d.requestedUsdc, aiLtvLoanCeiling);

  let safeApprovedUsdc = Math.round(raw.proposedApprovedUsdc * 1e6) / 1e6;
  if (!Number.isFinite(safeApprovedUsdc) || safeApprovedUsdc > absoluteCeiling) {
    safeApprovedUsdc = absoluteCeiling;
    clamped = true;
    notes.push(`Approved USDC clamped to safety ceiling $${absoluteCeiling.toFixed(2)}`);
  }
  if (safeApprovedUsdc < 0) safeApprovedUsdc = 0;

  let action = raw.strategyAction;
  if (safeApprovedUsdc === 0 && action !== "REJECT" && action !== "CIRCUIT_BREAKER_PAUSE") {
    action = "REJECT";
  } else if (safeApprovedUsdc < d.requestedUsdc && action === "APPROVE") {
    action = "DOWNSIZE_APPROVE";
  }

  // Venue and unwind are decided at defense time (decideDefense), not when a loan is opened.
  return {
    strategyAction: action,
    proposedLtvBps: safeLtvBps,
    proposedApprovedUsdc: safeApprovedUsdc,
    exitVenuePreference: d.exitQuote.venue,
    preemptiveUnwindPct: 0,
    reasoning: raw.reasoning,
    modelUsed,
    clampedByGuardrail: clamped,
    guardrailNote: notes.length > 0 ? notes.join("; ") : undefined,
  };
}

/** The first {...} object in a model reply, tolerating code fences or text around it. */
export function extractJson(text: string): string {
  const t = text.split("```json").join("").split("```").join("").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  return start >= 0 && end > start ? t.slice(start, end + 1) : t;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (bps: number) => (bps > 100_000 ? "over 1,000%" : `${(bps / 100).toFixed(1)}%`);

/** Numbers and comparisons computed in code. The model may only quote these. */
export function buildUnderwriteFacts(d: ValuationDecision): string[] {
  const facts = [
    `Collateral: ${d.collateralAmount} ${d.collateralSymbol}. Requested loan: ${usd(d.requestedUsdc)}.`,
    `Oracle value: ${usd(d.oracleValueUsdc)}. Real Jupiter sell quote for this exact size: ${usd(d.exitQuote.bestExitUsdc)}.`,
    d.exitQuote.bestExitUsdc < d.oracleValueUsdc
      ? `The sell quote is ${pct(d.haircutBps)} below the oracle value, so collateral is valued at the sell quote ${usd(d.collateralValueUsdc)}.`
      : `The sell quote is not below the oracle value, so collateral is valued at the oracle value ${usd(d.collateralValueUsdc)}.`,
    `Max LTV after the exit penalty: ${pct(d.effectiveLtvBps)}. Liquidation capacity within slippage cap: ${usd(d.liquidationCapacityUsdc)}.`,
    `Largest safe loan: ${usd(d.maxLoanUsdc)} (${d.reasonCode}).`,
  ];
  if (d.borrowerCredit) {
    const c = d.borrowerCredit;
    facts.push(
      `Borrower credit (on-chain credit account): ${c.tier}, ${c.loansRepaid} repaid, ${c.loansLiquidated} liquidated. LTV ceiling adjusted by ${c.adjustBps >= 0 ? "+" : ""}${(c.adjustBps / 100).toFixed(1)}%.`
    );
  }
  if (typeof d.attackCostUsdc === "number" && d.attackCostDetail) {
    facts.push(
      `Faking this collateral's price up ${d.attackCostDetail.targetRisePct}% (the point where a loan pays more than the collateral is worth) would cost ${d.attackCostDetail.isLowerBound ? "at least " : ""}${usd(d.attackCostUsdc)} across ${d.attackCostDetail.venues.map((v) => v.venue).join(", ")}.`
    );
  }
  if (d.manipulationFlagged) {
    facts.push(
      `Oracle and live sell price differ by ${pct(d.spotDivergenceBps)}, above the manipulation limit. The market must pause.`
    );
  }
  return facts;
}

function plainSummary(d: ValuationDecision, final: AgentStrategyProposal): string {
  if (d.manipulationFlagged) {
    return `The oracle says ${usd(d.oracleValueUsdc)} but this collateral really sells for ${usd(d.exitQuote.bestExitUsdc)} (gap ${pct(d.spotDivergenceBps)}). That gap looks like price manipulation, so the loan is refused and the market paused.`;
  }
  if (final.proposedApprovedUsdc <= 0) {
    return `Refused: ${d.reasonCode.replace(/_/g, " ").toLowerCase()}. The collateral sells for ${usd(d.exitQuote.bestExitUsdc)} right now.`;
  }
  return `The collateral sells for ${usd(d.exitQuote.bestExitUsdc)} right now against an oracle value of ${usd(d.oracleValueUsdc)}, so it is valued at ${usd(d.collateralValueUsdc)}. Approved ${usd(final.proposedApprovedUsdc)} of the ${usd(d.requestedUsdc)} asked at ${pct(final.proposedLtvBps)} LTV.`;
}

/**
 * Keeps the model's wording only if every dollar figure and percentage in it matches a number
 * the code computed. Otherwise the explanation is written from the computed numbers.
 */
export function checkedReasoning(
  reasoning: string,
  facts: string[],
  d: ValuationDecision,
  final: AgentStrategyProposal
): string {
  const allowed = new Set<string>();
  const add = (text: string) => {
    for (const m of text.matchAll(/\$?([0-9][0-9,]*\.?[0-9]*)%?/g)) {
      const n = Number(m[1].replace(/,/g, ""));
      if (Number.isFinite(n)) allowed.add(n.toFixed(1));
    }
  };
  facts.forEach(add);
  add(usd(final.proposedApprovedUsdc));
  add(pct(final.proposedLtvBps));
  add(`${final.proposedLtvBps}`);

  const text = (reasoning || "").trim();
  if (!text) return plainSummary(d, final);
  const used = [...text.matchAll(/\$([0-9][0-9,]*\.?[0-9]*)|([0-9][0-9,]*\.?[0-9]*)%/g)];
  const ok = used.every((m) => {
    const n = Number((m[1] ?? m[2]).replace(/,/g, ""));
    return allowed.has(n.toFixed(1));
  });
  return ok ? text : plainSummary(d, final);
}

export interface DefenseContext {
  loanId: number;
  symbol: string;
  health: number;
  warningHealth: number;
  collateralAmount: number;
  debtUsdc: number;
  exitValueUsdc: number;
  /** Smallest chunk count that keeps every chunk inside the slippage-capped capacity. */
  minChunks: number;
  facts: string[];
  quoteLadder: Array<{ size: number; usdcOut: number }>;
  telemetry: OrderbookTelemetry;
  /** Health at the independent exchange price. */
  cexHealth?: number;
  /** How far the pool sits below the exchange price. */
  poolDiscountBps?: number;
  /** True only when the pool looks manipulated, the exchange health is safe, and the hold time is not used up. */
  holdAllowed?: boolean;
  holdReason?: string;
}

export type MoveVerdict = "MANUFACTURED_DUMP" | "REAL_MOVE" | "UNSURE";

/** Defense text is kept only if every figure in it appears in the facts; otherwise it is rewritten. */
export function checkedDefenseReasoning(
  reasoning: string,
  ctx: DefenseContext,
  action: string,
  sellTokens: number,
  chunkCount: number
): string {
  const fallback =
    action === "HOLD"
      ? ctx.health < 1
        ? `Holding: ${ctx.holdReason ?? "the rulebook permits a hold"}`
        : `Holding: exit health ${ctx.health.toFixed(3)} is above the liquidation line.`
      : action === "PARTIAL_UNWIND"
        ? `Selling ${sellTokens} ${ctx.symbol} early in ${chunkCount} chunk(s) to bring health back up from ${ctx.health.toFixed(3)}.`
        : `Liquidating in ${chunkCount} chunk(s): exit health ${ctx.health.toFixed(3)} is below 1.000${ctx.holdReason ? ` and ${ctx.holdReason.charAt(0).toLowerCase()}${ctx.holdReason.slice(1)}` : ""}`;
  const text = reasoning.trim();
  if (!text) return fallback;
  const allowed = new Set<string>();
  const add = (t: string) => {
    for (const m of t.matchAll(/([0-9][0-9,]*\.?[0-9]*)/g)) {
      const n = Number(m[1].replace(/,/g, ""));
      if (Number.isFinite(n)) {
        allowed.add(n.toFixed(1));
        allowed.add(n.toFixed(0));
      }
    }
  };
  [...ctx.facts, String(sellTokens), String(chunkCount), String(ctx.minChunks), "50", "1.0", "1.000"].forEach(add);
  const used = [...text.matchAll(/([0-9][0-9,]*\.?[0-9]*)/g)].map((m) => Number(m[1].replace(/,/g, "")));
  const ok = used.every((n) => !Number.isFinite(n) || allowed.has(n.toFixed(1)) || allowed.has(n.toFixed(0)));
  return ok ? text : fallback;
}

export interface DefenseDecision {
  action: "HOLD" | "PARTIAL_UNWIND" | "CHUNKED_LIQUIDATION";
  /** The model's own reading of the price move, from raw evidence. */
  verdict?: MoveVerdict;
  /** Collateral to sell now, in tokens. */
  sellTokens: number;
  chunkCount: number;
  reasoning: string;
  modelUsed: string;
  clampedByGuardrail: boolean;
  guardrailNote?: string;
}

export function clampDefenseDecision(
  raw: { action?: string; unwindPct?: number; chunkCount?: number; reasoning?: string; verdict?: string },
  ctx: DefenseContext,
  modelUsed: string
): DefenseDecision {
  const notes: string[] = [];
  let action = (raw.action ?? "").toUpperCase() as DefenseDecision["action"];
  if (!["HOLD", "PARTIAL_UNWIND", "CHUNKED_LIQUIDATION"].includes(action)) {
    // Safe default without the model: hold when the rulebook permits it (the pool may be
    // manipulated), otherwise liquidate below 1.0.
    action = ctx.health < 1 && !ctx.holdAllowed ? "CHUNKED_LIQUIDATION" : "HOLD";
    if (modelUsed.startsWith("rules-only")) notes.push("Fixed rules decided (AI unavailable)");
    else notes.push("Model returned no valid action; fixed rules decided");
  }
  if (ctx.health < 1 && action !== "CHUNKED_LIQUIDATION") {
    if (action === "HOLD" && ctx.holdAllowed) {
      // The one place the agent may overrule the liquidation rule: a suspected manufactured dump,
      // with the loan still safe at the exchange price, inside the policy's hold time.
      notes.push(`Held below 1.000 on purpose: ${ctx.holdReason ?? "pool looks manipulated"}`);
    } else {
      notes.push(
        `Health ${ctx.health.toFixed(3)} is below 1.000, liquidation is mandatory${ctx.holdReason ? ` (${ctx.holdReason})` : ""}`
      );
      action = "CHUNKED_LIQUIDATION";
    }
  }

  let chunkCount = Math.round(Number(raw.chunkCount) || ctx.minChunks);
  if (chunkCount < ctx.minChunks) {
    notes.push(`Chunks raised to ${ctx.minChunks} to stay inside the slippage cap`);
    chunkCount = ctx.minChunks;
  }
  // The model may spread a sale over up to 8 chunks, but never fewer than the slippage cap requires.
  const maxChunks = Math.max(8, ctx.minChunks);
  if (chunkCount > maxChunks) chunkCount = maxChunks;

  let sellTokens = 0;
  if (action === "CHUNKED_LIQUIDATION") {
    sellTokens = ctx.collateralAmount;
  } else if (action === "PARTIAL_UNWIND") {
    let p = Number(raw.unwindPct) || 0;
    if (p > 50) {
      notes.push("Partial unwind capped at 50%");
      p = 50;
    }
    if (p <= 0) {
      action = "HOLD";
    } else {
      sellTokens = Math.round(ctx.collateralAmount * (p / 100) * 10_000) / 10_000;
      // A partial sale still respects the per-chunk slippage cap.
      const partialMin = Math.max(1, Math.ceil(ctx.minChunks * (sellTokens / ctx.collateralAmount)));
      chunkCount = Math.max(partialMin, Math.min(chunkCount, Math.max(8, partialMin)));
    }
  }
  if (action === "HOLD") {
    sellTokens = 0;
    chunkCount = 0;
  }

  const verdictRaw = String(raw.verdict ?? "").toUpperCase();
  const verdict: MoveVerdict | undefined = ["MANUFACTURED_DUMP", "REAL_MOVE", "UNSURE"].includes(verdictRaw)
    ? (verdictRaw as MoveVerdict)
    : undefined;
  return {
    action,
    verdict,
    sellTokens,
    chunkCount,
    reasoning: checkedDefenseReasoning(raw.reasoning ?? "", ctx, action, sellTokens, chunkCount),
    modelUsed,
    clampedByGuardrail: notes.some((n) => !n.startsWith("Held below")),
    guardrailNote: notes.length > 0 ? notes.join("; ") : undefined,
  };
}

/**
 * Autonomous AI Strategy Brain for Colending.
 * Synthesizes live Jupiter depth, exchange order book skew/spread/trade velocity,
 * oracle-vs-exit drift, and active portfolio exposure to decide lending & defense strategy
 * inside the deterministic safety envelope.
 */
export class StrategyAgent {
  private readonly anthropic: AnthropicProvider | null;

  constructor(
    private readonly config: AgentConfig,
    anthropicClient?: AnthropicMessagesClient
  ) {
    this.anthropic =
      config.anthropicApiKey || anthropicClient
        ? new AnthropicProvider(config.anthropicApiKey, config.anthropicModel || DEFAULT_ANTHROPIC_MODEL, anthropicClient)
        : null;
  }

  /** The provider named by LLM_PROVIDER has a key (the second choice after Claude). */
  private legacyConfigured(): boolean {
    if (this.config.llmProvider === "glm") return Boolean(this.config.glmApiKey);
    if (this.config.llmProvider === "gemini") return Boolean(this.config.geminiApiKey);
    return Boolean(this.config.openaiApiKey);
  }

  private legacyModelName(): string {
    return this.config.llmProvider === "glm"
      ? `glm:${this.config.glmModel}`
      : this.config.llmProvider === "gemini"
        ? `gemini:${this.config.geminiModel}`
        : `openai:${this.config.openaiModel}`;
  }

  isConfigured(): boolean {
    return this.anthropic !== null || this.legacyConfigured();
  }

  /** The model that answers first: Claude when ANTHROPIC_API_KEY is set, else LLM_PROVIDER's model. */
  modelName(): string {
    if (this.anthropic) return `anthropic:${this.anthropic.model}`;
    return this.isConfigured() ? this.legacyModelName() : "rules-only";
  }

  /** One model call at a time: the free GLM tier rejects parallel calls, which used to drop the agent to rules-only. */
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * Asks the models in order: Claude (if ANTHROPIC_API_KEY is set), then LLM_PROVIDER's model.
   * Throws when none answers, and the caller falls back to the fixed rules.
   */
  private async complete(prompt: string, schema: OutputSchema): Promise<{ text: string; model: string }> {
    if (!this.isConfigured()) throw new Error("No LLM API key configured");
    const run = async (): Promise<{ text: string; model: string }> => {
      const errors: unknown[] = [];
      if (this.anthropic) {
        try {
          // The SDK retries once on its own; no extra loop here.
          return { text: await this.anthropic.complete(prompt, schema), model: `anthropic:${this.anthropic.model}` };
        } catch (err) {
          errors.push(err);
          console.error("[colending/strategy] Claude unavailable:", err instanceof Error ? err.message : err);
        }
      }
      if (this.legacyConfigured()) {
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            const text =
              this.config.llmProvider === "glm"
                ? await this.callGlm(prompt)
                : this.config.llmProvider === "gemini"
                  ? await this.callGemini(prompt)
                  : await this.callOpenAi(prompt);
            return { text, model: this.legacyModelName() };
          } catch (err) {
            errors.push(err);
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          }
        }
      }
      throw errors[errors.length - 1] ?? new Error("No model answered");
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Underwriting strategy. The model may tighten LTV or downsize inside the fixed safety envelope.
   * If the model is unreachable, the fixed rules decide alone and the response says so.
   */
  async decideStrategy(ctx: StrategyContext): Promise<AgentStrategyProposal> {
    const facts = buildUnderwriteFacts(ctx.deterministic);
    let parsed: RawAiStrategyOutput;
    let modelUsed = this.modelName();
    try {
      const answer = await this.complete(this.buildPrompt(ctx, facts), STRATEGY_OUTPUT_SCHEMA);
      modelUsed = answer.model;
      parsed = this.parseJsonOutput(answer.text);
    } catch (err) {
      console.error("[colending/strategy] LLM unavailable, fixed rules decide alone:", err);
      modelUsed = "rules-only (AI unavailable)";
      parsed = {
        strategyAction: ctx.deterministic.action === "REJECT" ? "REJECT" : "APPROVE",
        proposedLtvBps: ctx.deterministic.effectiveLtvBps,
        proposedApprovedUsdc: ctx.deterministic.approvedUsdc,
        exitVenuePreference: ctx.deterministic.exitQuote.venue,
        preemptiveUnwindPct: 0,
        reasoning: "",
      };
    }

    const verified = verifyAndClampStrategy(parsed, ctx, modelUsed);
    verified.reasoning = checkedReasoning(verified.reasoning, facts, ctx.deterministic, verified);
    return verified;
  }

  /**
   * Defense decision for one open loan whose exit-based health is in the warning band or below 1.
   * The model chooses HOLD, a partial unwind, or a chunked liquidation and how many chunks; the
   * guardrail forces liquidation below health 1.0 and bounds sizes by the slippage capacity.
   */
  async decideDefense(ctx: DefenseContext): Promise<DefenseDecision> {
    const prompt = JSON.stringify(
      {
        role: "Colending defense agent on Solana",
        instruction:
          "An open loan's exit-based health is low. First judge the price move from the evidence: is it a MANUFACTURED_DUMP (someone pushed the Solana pools down to force liquidations while the wider market did not move), a REAL_MOVE (the market really fell), or UNSURE? Weigh the gap between the pools and the exchange prices, whether the exchange sources agree with each other, the orderbook skew, spread and recent trades, and the quote ladder. Then act. Health = (real Jupiter sell value x liquidation threshold) / debt. Below 1.0 you must liquidate (you choose the number of chunks: more chunks, less price impact, more time exposed) UNLESS guardrails.holdAllowed is true, in which case you may HOLD rather than sell into pools you judge manipulated; if you judge the move real, liquidate. Between 1.0 and the warning level you may HOLD or sell up to 50% early (PARTIAL_UNWIND). Return ONLY JSON matching outputSchema. In reasoning, only use numbers that appear in facts.",
        facts: ctx.facts,
        quoteLadder: ctx.quoteLadder,
        orderbook: ctx.telemetry,
        guardrails: {
          mustLiquidate: ctx.health < 1 && !ctx.holdAllowed,
          holdAllowed: Boolean(ctx.holdAllowed),
          maxUnwindPct: 50,
          minChunks: ctx.minChunks,
          maxChunks: Math.max(8, ctx.minChunks),
        },
        outputSchema: {
          verdict: "MANUFACTURED_DUMP | REAL_MOVE | UNSURE",
          action: "HOLD | PARTIAL_UNWIND | CHUNKED_LIQUIDATION",
          unwindPct: "0-50, only for PARTIAL_UNWIND",
          chunkCount: "integer minChunks..maxChunks, only for CHUNKED_LIQUIDATION",
          reasoning: "2 short sentences",
        },
      },
      null,
      2
    );

    let modelUsed = this.modelName();
    let raw: { action?: string; unwindPct?: number; chunkCount?: number; reasoning?: string; verdict?: string } = {};
    // Absurd inputs (for example a replayed oracle at 1e22) never reach the model.
    const sane =
      Number.isFinite(ctx.debtUsdc) && ctx.debtUsdc < 1e9 && (ctx.cexHealth === undefined || ctx.cexHealth < 1e4);
    if (!sane) return clampDefenseDecision({}, ctx, "rules-only (inputs out of range)");
    try {
      const answer = await this.complete(prompt, DEFENSE_OUTPUT_SCHEMA);
      modelUsed = answer.model;
      raw = JSON.parse(extractJson(answer.text));
    } catch (err) {
      console.error("[colending/defense-ai] LLM unavailable, fixed rules decide alone:", err);
      modelUsed = "rules-only (AI unavailable)";
    }
    return clampDefenseDecision(raw, ctx, modelUsed);
  }

  private buildPrompt(ctx: StrategyContext, facts: string[]): string {
    const d = ctx.deterministic;
    const t = ctx.telemetry;
    return JSON.stringify(
      {
        role: "Colending Autonomous Solana DeFi Risk & Strategy Agent",
        instruction:
          "Read the live Jupiter quotes, exchange order book skew/spread/trade velocity, oracle-vs-exit gap and the open book. Choose a lending decision strictly WITHIN the deterministic safety envelope. You MAY tighten LTV or downsize further if orderbook skew is negative, spread is wide, or book concentration is high. Do not do arithmetic in your reasoning: only quote numbers that appear in facts, and only state comparisons that facts state. Return ONLY valid JSON matching the outputSchema.",
        facts,
        liveTelemetry: {
          market: d.collateralSymbol,
          collateralAmount: d.collateralAmount,
          requestedUsdc: d.requestedUsdc,
          oraclePriceUsd: d.oraclePriceUsd,
          oracleValueUsdc: d.oracleValueUsdc,
          exitQuote: d.exitQuote,
          spotDivergenceBps: d.spotDivergenceBps,
          totalHaircutBps: d.haircutBps,
          jupiterDepthUsdc: ctx.v2DepthUsdc,
          exchangeOrderbook: t,
          activeBookDebtUsdc: ctx.activeOpenDebtUsdc,
        },
        deterministicGuardrails: {
          maxSafeLtvBps: d.effectiveLtvBps,
          minLtvBps: ctx.minLtvBps,
          liquidationCapacityUsdc: d.liquidationCapacityUsdc,
          maxSafeLoanUsdc: d.maxLoanUsdc,
          manipulationFlagged: d.manipulationFlagged,
          deterministicAction: d.action,
          deterministicReasonCode: d.reasonCode,
        },
        outputSchema: {
          strategyAction:
            "APPROVE | PROACTIVE_TIGHTEN_LTV | DOWNSIZE_APPROVE | PREEMPTIVE_PARTIAL_UNWIND | ROUTE_V2_V3_SPLIT | CIRCUIT_BREAKER_PAUSE | REJECT",
          proposedLtvBps: "integer <= maxSafeLtvBps",
          proposedApprovedUsdc: "number <= maxSafeLoanUsdc",
          reasoning: "2 short sentences; numbers only from facts",
        },
      },
      null,
      2
    );
  }

  private async callGlm(prompt: string): Promise<string> {
    const endpoints = [
      this.config.glmBaseUrl,
      "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    ];
    let lastError = "GLM request failed";

    for (const url of endpoints) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.config.glmApiKey}`,
            },
            signal: AbortSignal.timeout(25_000),
            body: JSON.stringify({
              model: this.config.glmModel,
              thinking: { type: "disabled" },
              temperature: 0.15,
              max_tokens: 600,
              messages: [
                {
                  role: "system",
                  content:
                    "You are Colending, an autonomous DeFi credit & risk agent on Solana. Output strictly valid JSON matching outputSchema with no markdown fences.",
                },
                { role: "user", content: prompt },
              ],
            }),
          });
          if (res.status === 429) {
            lastError = `GLM HTTP 429 on ${url}`;
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          if (!res.ok) {
            lastError = `GLM API HTTP ${res.status}: ${await res.text()}`;
            break;
          }
          const json = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const text = json.choices?.[0]?.message?.content?.trim();
          if (text) return text;
          lastError = "GLM returned empty message content";
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
    }
    throw new Error(lastError);
  }

  private async callGemini(prompt: string): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.config.geminiModel
    )}:generateContent?key=${encodeURIComponent(this.config.geminiApiKey)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.15,
          maxOutputTokens: 300,
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Gemini Strategy API error HTTP ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("Gemini Strategy API returned empty response");
    return text;
  }

  private async callOpenAi(prompt: string): Promise<string> {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.openaiApiKey}`,
      },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        model: this.config.openaiModel,
        response_format: { type: "json_object" },
        temperature: 0.15,
        max_tokens: 300,
        messages: [
          {
            role: "system",
            content:
              "You are Colending, an autonomous DeFi credit & risk agent on Solana. Output strictly valid JSON.",
          },
          { role: "user", content: prompt },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI Strategy API error HTTP ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = json.choices?.[0]?.message?.content;
    if (!text) throw new Error("OpenAI Strategy API returned empty response");
    return text;
  }

  private parseJsonOutput(rawText: string): RawAiStrategyOutput {
    const cleaned = extractJson(rawText);
    const parsed = JSON.parse(cleaned) as Partial<RawAiStrategyOutput>;
    if (!parsed.strategyAction || typeof parsed.reasoning !== "string") {
      throw new Error(`Invalid JSON strategy payload from LLM: ${cleaned}`);
    }
    return {
      strategyAction: parsed.strategyAction,
      proposedLtvBps: Number(parsed.proposedLtvBps ?? 0),
      proposedApprovedUsdc: Number(parsed.proposedApprovedUsdc ?? 0),
      exitVenuePreference: parsed.exitVenuePreference ?? "combined",
      preemptiveUnwindPct: Number(parsed.preemptiveUnwindPct ?? 0),
      reasoning: parsed.reasoning,
    };
  }
}
