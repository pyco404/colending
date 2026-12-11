/**
 * Colending's rulebook, stored in the program's Policy account (PDA seed "policy").
 *
 * The Policy account's authority is the admin wallet. The agent key can read these numbers but
 * the program refuses any change it signs, so the agent's limits are set by the humans who hold the
 * admin key, in public, and every change is an on-chain transaction.
 */

export type PolicySource = "chain" | "cached" | "defaults";

export interface KoRemaPolicy {
  /** Refuse and pause when oracle and real exit quote split by more than this (bps). */
  maxDivergenceBps: number;
  /** Largest slippage the agent accepts when it sells collateral (bps). */
  maxSlippageBps: number;
  /** Starting loan to value for a healthy market (bps). */
  baseLtvBps: number;
  /** Floor the loan to value can be cut to before the market stops lending (bps). */
  minLtvBps: number;
  /** A new loan must open at or above this health factor. */
  minOpeningHealth: number;
  /** Longest the agent may hold off liquidating into a suspected manipulated dump (minutes). */
  maxHoldMinutes: number;
  /** During a hold, the loan must stay at or above this health priced on the CEX reference. */
  holdMinCexHealth: number;
  /** Only hold when the attack would cost at least loan size / this factor. */
  attackCostSafetyFactor: number;
  /** Largest single loan in USDC. */
  perLoanCapUsdc: number;
  /** Plain words explanation (the Policy account's text). */
  policyText: string;
  source: PolicySource;
  /** ISO time the values were read from chain (null for defaults). */
  readAt: string | null;
}

export type PolicyNumberKey = Exclude<keyof KoRemaPolicy, "policyText" | "source" | "readAt">;

export const POLICY_NUMBER_FIELDS: PolicyNumberKey[] = [
  "maxDivergenceBps",
  "maxSlippageBps",
  "baseLtvBps",
  "minLtvBps",
  "minOpeningHealth",
  "maxHoldMinutes",
  "holdMinCexHealth",
  "attackCostSafetyFactor",
  "perLoanCapUsdc",
];

export const DEFAULT_POLICY_VALUES: Record<PolicyNumberKey, number> = {
  maxDivergenceBps: 1500,
  maxSlippageBps: 300,
  baseLtvBps: 7000,
  minLtvBps: 3500,
  minOpeningHealth: 1.25,
  maxHoldMinutes: 30,
  holdMinCexHealth: 1.05,
  attackCostSafetyFactor: 0.5,
  perLoanCapUsdc: 500,
};

export const DEFAULT_POLICY_TEXT = `# Colending rulebook

These limits bind the Colending lending agent. They live in the program's Policy account, whose authority is the admin wallet. The program refuses any change signed by the agent's key. The agent applies them before it signs anything; on chain, the program itself enforces the per loan cap, that a loan never exceeds what was asked, the market exposure cap and available liquidity.

- maxDivergenceBps (1500): if the oracle price and the real Jupiter sell quote differ by more than 15%, the agent refuses new loans and pauses the market.
- maxSlippageBps (300): the agent never sells collateral for more than 3% below the quote it just read.
- baseLtvBps (7000): a healthy market lends up to 70% of what the collateral really sells for.
- minLtvBps (3500): when liquidity gets thin the agent cuts the limit, but never below 35%. Below that it stops lending.
- minOpeningHealth (1.25): a new loan must start with a health factor of at least 1.25.
- maxHoldMinutes (30): when the on-chain price falls far below the exchanges, the agent may hold for up to 30 minutes instead of liquidating into pools that may be manipulated. Holding is the default; the AI can choose to liquidate if it judges the move real.
- holdMinCexHealth (1.05): the agent only waits if the loan is still at least 1.05 healthy at the exchange reference price.
- attackCostSafetyFactor (0.5): total lending in a market stays under this share of what it would cost, right now, to buy the Solana pools and every exchange book the oracle reads up to the point where a loan is worth more than its collateral.
- perLoanCapUsdc (500): no single loan is larger than 500 USDC.
`;

export const DEFAULT_POLICY: KoRemaPolicy = {
  ...DEFAULT_POLICY_VALUES,
  policyText: DEFAULT_POLICY_TEXT,
  source: "defaults",
  readAt: null,
};

/** The Policy account as the Anchor client decodes it. */
export interface PolicyAccount {
  maxDivergenceBps: number;
  maxSlippageBps: number;
  baseLtvBps: number;
  minLtvBps: number;
  minOpeningHealthBps: number;
  maxHoldMinutes: number;
  holdMinCexHealthBps: number;
  attackCostSafetyBps: number;
  perLoanCapUsdc: { toString(): string };
  text: string;
}

/** Converts the on-chain integers (bps, USDC base units) to the policy the agent applies. */
export function policyFromAccount(acc: PolicyAccount, source: PolicySource = "chain"): KoRemaPolicy {
  return {
    maxDivergenceBps: acc.maxDivergenceBps,
    maxSlippageBps: acc.maxSlippageBps,
    baseLtvBps: acc.baseLtvBps,
    minLtvBps: acc.minLtvBps,
    minOpeningHealth: acc.minOpeningHealthBps / 10_000,
    maxHoldMinutes: acc.maxHoldMinutes,
    holdMinCexHealth: acc.holdMinCexHealthBps / 10_000,
    attackCostSafetyFactor: acc.attackCostSafetyBps / 10_000,
    perLoanCapUsdc: Number(acc.perLoanCapUsdc.toString()) / 1e6,
    policyText: acc.text && acc.text.trim() ? acc.text : DEFAULT_POLICY_TEXT,
    source,
    readAt: new Date().toISOString(),
  };
}

/** The integers scripts/setup-solana.ts writes to the Policy account. */
export function policyParams(values: Record<PolicyNumberKey, number> = DEFAULT_POLICY_VALUES) {
  return {
    maxDivergenceBps: Math.round(values.maxDivergenceBps),
    maxSlippageBps: Math.round(values.maxSlippageBps),
    baseLtvBps: Math.round(values.baseLtvBps),
    minLtvBps: Math.round(values.minLtvBps),
    minOpeningHealthBps: Math.round(values.minOpeningHealth * 10_000),
    maxHoldMinutes: Math.round(values.maxHoldMinutes),
    holdMinCexHealthBps: Math.round(values.holdMinCexHealth * 10_000),
    attackCostSafetyBps: Math.round(values.attackCostSafetyFactor * 10_000),
    perLoanCapUsdc: Math.round(values.perLoanCapUsdc * 1e6),
  };
}

function parseNum(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const s = raw.trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Env style defaults (MAX_DIVERGENCE_BPS etc.) that a deployment may already set. */
export interface PolicyEnvDefaults {
  maxDivergenceBps?: number;
  maxSlippageBps?: number;
  baseLtvBps?: number;
  minLtvBps?: number;
  minOpeningHealth?: number;
  maxHoldMinutes?: number;
  holdMinCexHealth?: number;
  attackCostSafetyFactor?: number;
  perLoanCapUsdc?: number;
}

/**
 * Merges a policy over env defaults. Values from chain (source "chain" or "cached") win over env;
 * when the policy is only built in defaults, env values win over the built in defaults.
 */
export function mergePolicyOverEnv(policy: KoRemaPolicy, env: PolicyEnvDefaults): KoRemaPolicy {
  const out: KoRemaPolicy = { ...policy };
  for (const field of POLICY_NUMBER_FIELDS) {
    const envValue = env[field];
    if (typeof envValue !== "number" || !Number.isFinite(envValue)) continue;
    if (policy.source === "defaults") out[field] = envValue;
  }
  return out;
}

/** Reads the env style defaults from process.env (same names the agent config already uses). */
export function policyEnvDefaultsFromProcess(env: NodeJS.ProcessEnv = process.env): PolicyEnvDefaults {
  const pick = (name: string): number | undefined => {
    const n = parseNum(env[name]);
    return n === null ? undefined : n;
  };
  return {
    maxDivergenceBps: pick("MAX_DIVERGENCE_BPS"),
    maxSlippageBps: pick("MAX_SLIPPAGE_BPS"),
    baseLtvBps: pick("BASE_LTV_BPS"),
    minLtvBps: pick("MIN_LTV_BPS"),
    minOpeningHealth: pick("MIN_OPENING_HEALTH"),
    maxHoldMinutes: pick("MAX_HOLD_MINUTES"),
    holdMinCexHealth: pick("HOLD_MIN_CEX_HEALTH"),
    attackCostSafetyFactor: pick("ATTACK_COST_SAFETY_FACTOR"),
    perLoanCapUsdc: pick("PER_LOAN_CAP_USDC"),
  };
}

// ---------------------------------------------------------------------------------------------
// Borrower credit (the program's BorrowerCredit account, PDA seed "borrower" + wallet)
// ---------------------------------------------------------------------------------------------

export type CreditTier = "new" | "good" | "strong" | "impaired";

/** Loan to value adjustment per tier, in bps. The caller still caps at the opening health ceiling. */
export const CREDIT_TIER_LTV_ADJUST_BPS: Record<CreditTier, number> = {
  strong: 300,
  good: 150,
  new: 0,
  impaired: -1500,
};

export type ClosedOutcome = "R" | "L";

/**
 * impaired: any liquidation in the last 3 closed loans
 * strong:   at least 3 repaid and 0 liquidated
 * good:     at least 1 repaid
 * new:      otherwise
 */
export function computeCreditTier(
  loansRepaid: number,
  loansLiquidated: number,
  recent: ClosedOutcome[]
): CreditTier {
  if (recent.slice(-3).includes("L")) return "impaired";
  if (loansRepaid >= 3 && loansLiquidated === 0) return "strong";
  if (loansRepaid >= 1) return "good";
  return "new";
}

export function parseRecentOutcomes(raw: string | undefined): ClosedOutcome[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is ClosedOutcome => s === "R" || s === "L")
    .slice(-3);
}

/** The account's recent outcomes (oldest first, 1 = repaid, 2 = liquidated, 0 = empty). */
export function recentFromAccount(recent: number[]): ClosedOutcome[] {
  return recent.filter((x) => x === 1 || x === 2).map((x) => (x === 1 ? "R" : "L"));
}

export const CREDIT_TIER_CODES: Record<CreditTier, number> = { new: 0, good: 1, strong: 2, impaired: 3 };
