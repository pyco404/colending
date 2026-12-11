import type {
  AgentIdentity,
  DecisionRecord,
  EnrichedPosition,
  MarketAccountRecord,
  MarketKey,
  MarketSnapshot,
  ValuationDecision,
} from "@ko-rema/shared";

export type BorrowOutcome = "approved" | "rejected" | "paused";

const API_BASE = process.env.NEXT_PUBLIC_AGENT_API_URL || "http://localhost:4000";

async function apiBase(): Promise<string> {
  return API_BASE;
}

export interface MarketWithAccount extends MarketSnapshot {
  oracleSource?: string;
  /** The Market PDA as the agent read it (the page also reads it itself). */
  onChain?: MarketAccountRecord | null;
}

/** One decision memo, read back from the agent's transactions. */
export interface LogEntry {
  signature: string;
  slot: number;
  blockTime: number | null;
  failed: boolean;
  sha256: string | null;
  compact: boolean;
  record: DecisionRecord | null;
  explorer: string;
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${await apiBase()}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers || {}),
      },
      cache: "no-store",
    });
  } catch {
    throw new Error("Can't reach the agent right now. It may be waking up, so try again in a few seconds.");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || "The agent is busy or waking up. Please try again in a few seconds.");
  }
  return (await res.json()) as T;
}

export interface AgentHeartbeat {
  loops?: {
    /** Loans are decided on request (the borrower asks, the agent answers at once). */
    underwrite: { onRequest: true; lastDecisionAt: number | null };
    defense: { everySec: number; lastCheckAt: number | null };
  };
}

export function fetchHeartbeat() {
  return apiFetch<AgentHeartbeat>("/health");
}

export function fetchMarkets() {
  return apiFetch<{ markets: MarketWithAccount[] }>("/api/markets");
}

export function fetchQuote(payload: {
  marketKey: MarketKey;
  collateralAmount: number;
  requestedUsdc: number;
  borrower?: string;
}) {
  return apiFetch<{ decision: ValuationDecision }>("/api/quote", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function fetchPositions(borrower?: string) {
  const qs = borrower ? `?borrower=${encodeURIComponent(borrower)}` : "";
  return apiFetch<{ positions: EnrichedPosition[] }>(`/api/positions${qs}`);
}

export function fetchLogs(market?: string) {
  const qs = market ? `?market=${encodeURIComponent(market)}` : "";
  return apiFetch<{ agent: string | null; cluster: string; logs: LogEntry[] }>(`/api/logs${qs}`);
}

export interface AgentCard extends AgentIdentity {
  name: string;
  description: string;
  explorer: string | null;
  decisionLog: string;
  endpoints: Record<string, string>;
  paid: Array<{ path: string; priceUsdc: number }>;
}

/** The agent's identity: its public key, the program it signs for, endpoints and track record. */
export function fetchAgentCard() {
  return apiFetch<AgentCard>("/agent");
}

/** The agent's answer to a loan request: approved comes with a transaction for the borrower to sign. */
export interface BorrowResult {
  decision: ValuationDecision;
  outcome: BorrowOutcome;
  transaction?: string;
  lastValidBlockHeight?: number;
  signature?: string;
  memo: string;
  sha256: string;
  memoIsCompact: boolean;
}

export function requestBorrow(payload: { marketKey: MarketKey; collateralAmount: number; requestedUsdc: number; borrower: string }) {
  return apiFetch<BorrowResult>("/api/borrow", { method: "POST", body: JSON.stringify(payload) });
}

export function requestFaucet(payload: { address: string; marketKey: MarketKey }) {
  return apiFetch<{
    symbol: string;
    amount: number;
    mint: string;
    signature: string;
    gasSol: number;
    usdc: number;
  }>("/api/faucet", { method: "POST", body: JSON.stringify(payload) });
}

export interface ReplayTrack {
  id: string;
  stage: "waiting" | "refused" | "failed";
  spikeSignature: string;
  market: string;
  collateral: number;
  requestedUsdc: number;
  outcome?: BorrowOutcome;
  decision?: ValuationDecision;
  decisionSignature?: string;
  message?: string;
  startedAt: string;
}

export function startAttackReplay() {
  return apiFetch<ReplayTrack>("/api/replay-attack", { method: "POST" });
}

export function fetchReplay(id: string) {
  return apiFetch<ReplayTrack>(`/api/replay-attack/${encodeURIComponent(id)}`);
}

export interface ScenarioInfo {
  kind: string;
  title: string;
  story: string;
  market: MarketKey;
}

export interface ScenarioResult {
  kind: string;
  title: string;
  story: string;
  simulated: true;
  evidence: string[];
  naive: { action: string; outcome: string };
  koRema: {
    action: string;
    amountUsdc?: number;
    sellTokens?: number;
    chunks?: number;
    reasoning: string;
    model: string;
    guardrailNote?: string;
    decidedBy?: "ai" | "rule_agreed" | "rule_overruled";
    reasonCode?: string;
    verdict?: string;
  };
  /** Signature of the decision memo transaction. */
  decisionSignature?: string;
  ranAt: string;
}

export function fetchScenarios() {
  return apiFetch<{ scenarios: ScenarioInfo[] }>("/api/scenarios");
}

export function runScenario(kind: string) {
  return apiFetch<{ result: ScenarioResult }>("/api/scenario", {
    method: "POST",
    body: JSON.stringify({ kind }),
  });
}
