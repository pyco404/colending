/**
 * Claude as the strategy agent's model. Same prompt as the other providers; the answer is
 * constrained to the same output schema with structured outputs (output_config.format), and the
 * caller validates and clamps it exactly as it does for every provider.
 */
import Anthropic from "@anthropic-ai/sdk";

export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";
/** Per attempt. The SDK retries once, so the agent waits at most about twice this before rules-only. */
export const ANTHROPIC_TIMEOUT_MS = 30_000;

const SYSTEM_PROMPT =
  "You are Colending, an autonomous DeFi credit & risk agent on Solana. Output strictly valid JSON matching outputSchema with no markdown fences.";

/** JSON schema of the underwriting answer (the prompt's outputSchema). */
export const STRATEGY_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    strategyAction: {
      type: "string",
      enum: [
        "APPROVE",
        "PROACTIVE_TIGHTEN_LTV",
        "DOWNSIZE_APPROVE",
        "PREEMPTIVE_PARTIAL_UNWIND",
        "ROUTE_V2_V3_SPLIT",
        "CIRCUIT_BREAKER_PAUSE",
        "REJECT",
      ],
    },
    proposedLtvBps: { type: "integer" },
    proposedApprovedUsdc: { type: "number" },
    reasoning: { type: "string" },
  },
  required: ["strategyAction", "proposedLtvBps", "proposedApprovedUsdc", "reasoning"],
  additionalProperties: false,
} as const;

/** JSON schema of the defense answer (the prompt's outputSchema). */
export const DEFENSE_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["MANUFACTURED_DUMP", "REAL_MOVE", "UNSURE"] },
    action: { type: "string", enum: ["HOLD", "PARTIAL_UNWIND", "CHUNKED_LIQUIDATION"] },
    unwindPct: { type: "number" },
    chunkCount: { type: "integer" },
    reasoning: { type: "string" },
  },
  required: ["verdict", "action", "unwindPct", "chunkCount", "reasoning"],
  additionalProperties: false,
} as const;

export type OutputSchema = typeof STRATEGY_OUTPUT_SCHEMA | typeof DEFENSE_OUTPUT_SCHEMA;

/** The one SDK call this adapter makes, so tests can pass a mock. */
export interface AnthropicMessagesClient {
  beta: { messages: { create: Anthropic["beta"]["messages"]["create"] } };
}

export class AnthropicProvider {
  private readonly client: AnthropicMessagesClient;

  constructor(
    apiKey: string,
    readonly model: string = DEFAULT_ANTHROPIC_MODEL,
    client?: AnthropicMessagesClient,
    private readonly timeoutMs: number = ANTHROPIC_TIMEOUT_MS
  ) {
    this.client = client ?? new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 1 });
  }

  /** Returns the model's JSON text. Throws on any API error, timeout, refusal or truncated answer. */
  async complete(prompt: string, schema: OutputSchema): Promise<string> {
    const response = await this.client.beta.messages.create(
      {
        model: this.model,
        max_tokens: 16_000,
        // A policy decline is re-run on the fallback model inside the same call.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema } },
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: prompt }],
      },
      { timeout: this.timeoutMs }
    );
    if (response.stop_reason === "refusal") {
      throw new Error(`Claude declined (${response.stop_details?.category ?? "no category"})`);
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error("Claude's answer was cut off at max_tokens");
    }
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    if (!text) throw new Error("Claude returned no text");
    return text;
  }
}
