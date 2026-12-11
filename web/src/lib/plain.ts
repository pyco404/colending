import type { ValuationDecision } from "@ko-rema/shared";
import type { LogEntry } from "@/lib/api";

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;

/** One plain sentence for why the agent answered the way it did. Never a code. */
export function reasonSentence(d: ValuationDecision): string {
  const code = d.reasonCode || "";
  const sym = d.collateralSymbol;
  if (code.startsWith("ORACLE_EXIT_DIVERGENCE")) {
    return `The price feed says your ${sym} is worth far more than it would sell for right now. That is what a faked price looks like, so the agent refused and paused the market.`;
  }
  switch (code) {
    case "APPROVED_AT_REQUESTED_SIZE":
      return `Your ${sym} would really sell for enough to cover this loan with room to spare, so the agent lends the full amount.`;
    case "DOWNSIZED_BY_EXIT_VALUATION_LTV":
      return `The agent lends against what your ${sym} would actually sell for on Jupiter, not the quoted price, so it offers less than you asked.`;
    case "DOWNSIZED_BY_LIQUIDATION_CAPACITY":
      return `Jupiter could not absorb a sale of all this ${sym} without a big price drop, so the agent lends only what it could safely recover.`;
    case "DOWNSIZED_BY_ATTACK_COST":
    case "CHEAP_TO_FAKE":
      return `It would be cheap for someone to fake the ${sym} price right now, so the agent keeps the loan small enough that faking it would not pay.`;
    case "DOWNSIZED_BY_MARKET_EXPOSURE":
    case "MARKET_EXPOSURE_FULL":
      return `Other borrowers already use most of what the ${sym} market can safely carry, so the agent offers only what is left.`;
    case "DOWNSIZED_BY_MARKET_HARD_CAP":
      return `This is above the largest single loan the rulebook allows, so the agent offers the maximum.`;
    case "COLLATERAL_TOO_SMALL":
      return `This much ${sym} is too small to back a loan. Try a larger deposit.`;
    case "INSUFFICIENT_LIQUIDATION_CAPACITY":
    case "NO_EXIT_LIQUIDITY":
      return `There is not enough ${sym} liquidity on Jupiter to sell this collateral if the loan went bad, so the agent will not lend.`;
    case "MARKET_PAUSED":
      return `The ${sym} market is paused after a suspicious price, so no new loans for now.`;
    default:
      return d.action === "REJECT"
        ? `The agent will not lend against this right now.`
        : `The agent offers ${usd(d.approvedUsdc)}.`;
  }
}

/** Headline for the agent's answer. */
export function verdictHeadline(d: ValuationDecision): string {
  if (d.action === "APPROVE") return `Yes: ${usd(d.approvedUsdc)} USDC`;
  if (d.action === "DOWNSIZE_APPROVE") return `${usd(d.approvedUsdc)} of the ${usd(d.requestedUsdc)} you asked`;
  if ((d.reasonCode || "").startsWith("ORACLE_EXIT_DIVERGENCE")) return "No. This price is fake.";
  return "No loan right now";
}

/** Turns an agent log entry into a short headline and sentence for the activity feed. */
export function eventLine(log: LogEntry): { title: string; body: string; tone: "ok" | "warn" | "stop" } | null {
  if (!log.record) return null;
  const r = log.record as unknown as {
    eventType: string;
    market?: string;
    loanId?: number | null;
    rationale?: string;
    payload?: Record<string, unknown>;
  };
  const p = (r.payload || {}) as Record<string, unknown>;
  const m = r.market || "";
  const loan = r.loanId != null ? `loan #${r.loanId}` : "";
  const why = (r.rationale || "")
    .replace(/\s+/g, " ")
    .replace(/\s*due to [A-Z][A-Z0-9_.+e-]{5,}\.?/g, ".")
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9.+e-]+)+\b/g, "")
    .replace(/\s+\./g, ".")
    .trim();
  switch (r.eventType) {
    case "UNDERWRITE_DECISION": {
      const action = String(p.action || "");
      const amt = Number(p.approvedUsdc || 0);
      if (action === "REJECT") return { title: `Refused ${loan} on ${m}`, body: why, tone: "stop" };
      return { title: `Lent ${usd(amt)} on ${m} (${loan})`, body: why, tone: "ok" };
    }
    case "CIRCUIT_BREAKER_TRIPPED":
      return { title: `Caught a fake ${m} price and paused ${m}`, body: why, tone: "stop" };
    case "CIRCUIT_BREAKER_RESET":
      return { title: `Reopened ${m}: prices agree again`, body: why, tone: "ok" };
    case "ATTACK_REPLAY_STARTED":
      return { title: `Someone replayed the Bonzo attack on ${m}`, body: "A fake price went into the devnet replay feed, followed by a loan request against it.", tone: "warn" };
    case "DEFENSE_DECISION":
      return { title: `Watching ${loan} on ${m}: ${String(p.action || "").replace(/_/g, " ").toLowerCase()}`, body: why, tone: "warn" };
    case "HEALTH_WARNING":
      return { title: `${loan} on ${m} got close to liquidation`, body: why, tone: "warn" };
    case "LIQUIDATION_CHUNK":
      return { title: `Sold part of ${loan} on ${m} in chunks`, body: why, tone: "warn" };
    case "CREDIT_UPDATED":
      return { title: `Updated a borrower's credit after ${loan || "a loan"}`, body: why, tone: "ok" };
    case "EXPOSURE_CAP_SET":
      return { title: `Set the ${m} lending cap from the cost to fake its price`, body: why, tone: "ok" };
    case "SCENARIO_RUN": {
      const ko = (p.koRema || {}) as Record<string, unknown>;
      return { title: `Lab test on ${m}: ${String(ko.action || "").toLowerCase()}`, body: why.replace(/^Simulation "[^"]*": (?:Ko-Rema|Desk|Colending) [^.]*\.\s*/, ""), tone: "warn" };
    }
    default:
      return null;
  }
}

export function timeAgo(unixSeconds: string | number | null | undefined): string {
  const s = Math.max(0, Date.now() / 1000 - Number(unixSeconds ?? 0));
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
