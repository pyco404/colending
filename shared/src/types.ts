export type SolanaCluster = "devnet" | "localnet" | "mainnet-beta";

export type MarketKey = "sol" | "jitosol" | "jup" | "orca";

export type MarketStatus = "active" | "tightened" | "paused";

export type UnderwriteAction = "APPROVE" | "DOWNSIZE_APPROVE" | "REJECT";

export type AgentStrategyAction =
  | "APPROVE"
  | "PROACTIVE_TIGHTEN_LTV"
  | "DOWNSIZE_APPROVE"
  | "PREEMPTIVE_PARTIAL_UNWIND"
  | "ROUTE_V2_V3_SPLIT"
  | "CIRCUIT_BREAKER_PAUSE"
  | "REJECT";

export type LoanStatus = "NONE" | "ACTIVE" | "REPAID" | "LIQUIDATED";

/** The market's on-chain account (Market PDA), as the app and the agent read it. */
export interface MarketAccountRecord {
  /** Market PDA address. */
  account: string;
  /** Collateral mint on the deployment cluster. */
  mint: string;
  status: MarketStatus;
  exposureUsdc: number;
  /** Set by the agent from the live cost to fake the price; 0 = not set yet. */
  exposureCapUsdc: number;
  maxLoanCapUsdc: number;
  liquidationThresholdBps: number;
  loansOpened: number;
  statusChangedAt: string | null;
}

/** The agent's identity: a public key, the program it signs for, and its track record. */
export interface AgentIdentity {
  agent: string;
  programId: string;
  cluster: SolanaCluster;
  /** Where any client can reach the agent. */
  endpoint: string;
  loansUnderwritten: string;
  attacksBlocked: string;
  badDebtUsdc: string;
  strategyModel: string;
  updatedAt?: string;
}

export interface OrderbookTelemetry {
  orderbookId: string | null;
  bidDepthUsdc: number;
  askDepthUsdc: number;
  bidAskSkew: number; // (bids - asks) / (bids + asks), range [-1, +1]
  spreadBps: number;
  recentTradeCount: number;
  recentVolumeUsdc: number;
}

export interface ExitQuoteBreakdown {
  venue: "jupiter" | "orderbook" | "combined";
  v2OutputUsdc: number;
  v3OutputUsdc: number;
  bestExitUsdc: number;
  effectiveExitPriceUsd: number;
  priceImpactBps: number;
  routeDescription: string;
}

export interface AgentStrategyProposal {
  strategyAction: AgentStrategyAction;
  proposedLtvBps: number;
  proposedApprovedUsdc: number;
  exitVenuePreference: "jupiter" | "orderbook" | "combined";
  preemptiveUnwindPct: number;
  reasoning: string;
  modelUsed: string;
  clampedByGuardrail: boolean;
  guardrailNote?: string;
}

export interface ValuationDecision {
  marketKey: MarketKey;
  collateralSymbol: string;
  collateralAmount: number;
  requestedUsdc: number;
  oraclePriceUsd: number;
  oracleValueUsdc: number;
  exitQuote: ExitQuoteBreakdown;
  collateralValueUsdc: number;
  haircutBps: number;
  spotDivergenceBps: number;
  effectiveLtvBps: number;
  liquidationCapacityUsdc: number;
  maxLoanUsdc: number;
  approvedUsdc: number;
  action: UnderwriteAction;
  manipulationFlagged: boolean;
  circuitBreakerTriggered: boolean;
  recommendedChunks: number[];
  reasonCode: string;
  strategy?: AgentStrategyProposal;
  explanation?: string;
  /** Live cost to fake this collateral's price (oracle books + pool) to the break-even point. */
  attackCostUsdc?: number;
  attackCostDetail?: { targetRisePct: number; isLowerBound: boolean; venues: Array<{ venue: string; costUsd: number }> };
  /** The borrower's credit account (Borrower PDA) and what it did to their LTV. */
  borrowerCredit?: { account: string; tier: string; adjustBps: number; loansRepaid: number; loansLiquidated: number };
}

export type DecisionEventType =
  | "UNDERWRITE_DECISION"
  | "AI_STRATEGY_ADJUSTMENT"
  | "MARKET_REPRICED"
  | "HEALTH_WARNING"
  | "LIQUIDATION_CHUNK"
  | "CIRCUIT_BREAKER_TRIPPED"
  | "CIRCUIT_BREAKER_RESET"
  | "CREDIT_UPDATED"
  | "EXPOSURE_CAP_SET"
  | "DEFENSE_DECISION"
  | "ATTACK_REPLAY_STARTED"
  | "SCENARIO_RUN";

/**
 * One agent decision. Written as an SPL Memo in the same transaction as, and right before, the
 * action it explains (the program refuses agent actions without it). Long records are written as a
 * compact form with the sha256 of the full JSON.
 */
export interface DecisionRecord {
  protocol: "ko-rema";
  version: "1.0";
  eventType: DecisionEventType;
  market: string;
  /** Market PDA (or the agent key for agent-wide events). */
  account: string;
  timestamp: string;
  loanId?: number;
  borrower?: string;
  payload: Record<string, unknown>;
  rationale: string;
}

export interface MarketSnapshot {
  key: MarketKey;
  symbol: string;
  /** Mainnet mint the prices and quotes come from. */
  mainnetMint: string;
  /** Collateral mint on the deployment cluster (a test mint on devnet). */
  mint: string;
  decimals: number;
  /** Market PDA. */
  account: string;
  status: MarketStatus;
  oraclePriceUsd: number;
  /** Where the oracle price came from (independent feed, or the testnet replay feed). */
  oracleSource?: string;
  exitPriceUsd: number;
  /** The real quote route the exit price comes from. */
  exitQuoteSource?: string;
  haircutBps: number;
  spotDivergenceBps: number;
  maxLtvBps: number;
  liquidationCapacityUsdc: number;
  maxLoanCapUsdc: number;
  v2DepthUsdc: number;
  v3BidDepthUsdc: number;
  /** Live cost to fake this market's price (oracle books + pool) to the break-even point. */
  attackCostUsd?: number;
  /** True when an order book ran out before the target: the real cost is higher. */
  attackCostIsLowerBound?: boolean;
  orderbookTelemetry: OrderbookTelemetry;
  updatedAt: string;
}

export interface EnrichedPosition {
  loanId: number;
  borrower: string;
  marketKey: MarketKey;
  collateralSymbol: string;
  collateralMint: string;
  collateralAmount: number;
  principalUsdc: number;
  accruedInterestUsdc: number;
  totalDebtUsdc: number;
  oracleValueUsdc: number;
  exitValueUsdc: number;
  haircutBps: number;
  exitHealthFactor: number;
  oracleHealthFactor: number;
  status: LoanStatus;
  /** Loan PDA. */
  account: string;
  /** Exit health in bps as last written on chain (at open, or by the agent after a sale). */
  healthBpsOnChain: number;
  openedAt: number;
}
