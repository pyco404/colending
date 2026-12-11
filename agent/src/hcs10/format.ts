/**
 * Builds the reply text: one short plain English sentence, then compact JSON.
 * HCS-10 messages over ~1000 bytes get pushed to an HCS-1 inscription by the SDK,
 * which is slow and costs more, so the JSON is trimmed to stay well under that.
 */
import type { ParsedRequest } from "./parser.js";

const MAX_DATA_BYTES = 700;

type Obj = Record<string, any>;

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function usd(v: unknown): string {
  const n = num(v);
  if (n === undefined) return "unknown";
  if (Math.abs(n) >= 1000) return `$${Math.round(n).toLocaleString("en-US")}`;
  if (Math.abs(n) >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toPrecision(3)}`;
}

function usdcAmt(v: unknown): string {
  const n = num(v);
  if (n === undefined) return "unknown";
  return `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC`;
}

function amount(v: number): string {
  return v.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function pct(bps: unknown): string {
  const n = num(bps);
  return n === undefined ? "unknown" : `${(n / 100).toFixed(1)}%`;
}

function round(v: unknown, dp = 6): unknown {
  const n = num(v);
  if (n === undefined) return v;
  return Number(n.toFixed(dp));
}

export function sentenceFor(req: ParsedRequest, result: unknown): string {
  const r = (result ?? {}) as Obj;
  if (req.op === "quote") {
    const sym = r.collateralSymbol ?? req.market.toUpperCase();
    const action = String(r.action ?? "");
    const approved = num(r.approvedUsdc) ?? 0;
    const exitValue = r.collateralValueUsdc ?? r.exitQuote?.bestExitUsdc;
    if (r.manipulationFlagged || r.circuitBreakerTriggered) {
      return `No loan: the ${sym} price looks manipulated right now (oracle and exit price ${pct(r.spotDivergenceBps)} apart), so Colending will not lend against it.`;
    }
    if (action === "REJECT" || approved <= 0) {
      return `No loan: ${amount(req.collateral)} ${sym} would only sell for about ${usd(exitValue)}, which does not cover ${usdcAmt(req.usdc)} (${r.reasonCode ?? "rejected"}).`;
    }
    if (action === "DOWNSIZE_APPROVE") {
      return `Partly approved: Colending can lend ${usdcAmt(approved)} (not ${usdcAmt(req.usdc)}) against ${amount(req.collateral)} ${sym}, because it would really sell for about ${usd(exitValue)}.`;
    }
    return `Approved: Colending can lend ${usdcAmt(approved)} against ${amount(req.collateral)} ${sym}, which would really sell for about ${usd(exitValue)}.`;
  }
  if (req.op === "assess") {
    const sym = req.market.toUpperCase();
    const size = req.collateral ?? num(r.collateralAmount);
    const exit = r.exitQuote ?? {};
    const exitValue = num(exit.bestExitUsdc) ?? num(r.collateralValueUsdc);
    const oracle = num(r.oraclePriceUsd);
    const real = r.manipulationFlagged
      ? `The price move does not look real: the oracle and the live exit price are ${pct(r.spotDivergenceBps)} apart.`
      : `The price looks real: the oracle and the live exit price are only ${pct(r.spotDivergenceBps)} apart.`;
    const attack = num(r.attackCostUsd);
    const fake =
      attack !== undefined
        ? ` Faking ${sym} up ${r.attackTargetRisePct ?? "far enough to steal"}% on SaucerSwap and the exchanges would cost about ${usd(attack)} right now${attack < 50_000 ? ", so I keep total lending against it small" : ", too much to be worth it"}.`
        : "";
    if (size && exitValue !== undefined) {
      const sheet = oracle !== undefined ? ` (exchanges say ${usd(oracle * size)})` : "";
      return `${amount(size)} ${sym} would really sell for about ${usd(exitValue)} on SaucerSwap${sheet}. ${real}${fake}`;
    }
    if (typeof r.summary === "string") return r.summary;
    return `${sym} oracle price is ${usd(oracle)}. ${real}`;
  }
  if (req.op === "markets") {
    const list: Obj[] = Array.isArray(result) ? (result as Obj[]) : [];
    if (!list.length) return "I could not load the markets just now, please ask again in a minute.";
    const parts = list.map(
      (m) =>
        `${m.symbol ?? m.key} ${usd(m.exitPriceUsd ?? m.oraclePriceUsd)} (${String(m.status ?? "").toLowerCase() || "live"}, max LTV ${pct(m.maxLtvBps)})`
    );
    return `Colending lends USDC against ${parts.join(", ")}.`;
  }
  return "";
}

function compactQuote(r: Obj): Obj {
  return {
    market: r.marketKey,
    collateral: r.collateralAmount,
    requestedUsdc: r.requestedUsdc,
    action: r.action,
    approvedUsdc: round(r.approvedUsdc, 2),
    maxLoanUsdc: round(r.maxLoanUsdc, 2),
    oraclePriceUsd: round(r.oraclePriceUsd),
    exitValueUsdc: round(r.collateralValueUsdc ?? r.exitQuote?.bestExitUsdc, 2),
    exitPriceUsd: round(r.exitQuote?.effectiveExitPriceUsd),
    priceImpactBps: round(r.exitQuote?.priceImpactBps, 1),
    spotDivergenceBps: round(r.spotDivergenceBps, 1),
    effectiveLtvBps: r.effectiveLtvBps,
    manipulationFlagged: r.manipulationFlagged,
    reasonCode: r.reasonCode,
  };
}

function compactMarket(m: Obj): Obj {
  return {
    key: m.key,
    symbol: m.symbol,
    status: m.status,
    oraclePriceUsd: round(m.oraclePriceUsd),
    exitPriceUsd: round(m.exitPriceUsd),
    spotDivergenceBps: round(m.spotDivergenceBps, 1),
    maxLtvBps: m.maxLtvBps,
    maxLoanCapUsdc: round(m.maxLoanCapUsdc, 0),
  };
}

function compactAssess(r: Obj): Obj {
  const exit = r.exitQuote && typeof r.exitQuote === "object" ? r.exitQuote : undefined;
  const out: Obj = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === "exitQuote" || k === "strategy" || k === "explanation") continue;
    if (v === null || ["string", "number", "boolean"].includes(typeof v)) out[k] = round(v);
  }
  if (exit) {
    out.exitValueUsdc = round(exit.bestExitUsdc, 2);
    out.exitPriceUsd = round(exit.effectiveExitPriceUsd);
    out.priceImpactBps = round(exit.priceImpactBps, 1);
    out.venue = exit.venue;
  }
  return out;
}

function stripUndefined(o: unknown): unknown {
  return JSON.parse(JSON.stringify(o ?? null));
}

/** Escaped JSON size inside the HCS-10 envelope roughly doubles quotes, so measure that. */
function envelopeBytes(data: string): number {
  return Buffer.byteLength(JSON.stringify(data));
}

export function buildReply(req: ParsedRequest, result: unknown): string {
  const sentence = sentenceFor(req, result);
  let payload: unknown;
  if (req.op === "quote") payload = compactQuote((result ?? {}) as Obj);
  else if (req.op === "assess") payload = compactAssess((result ?? {}) as Obj);
  else if (req.op === "markets") payload = (Array.isArray(result) ? result : []).map((m) => compactMarket(m as Obj));
  else payload = result;

  const body = { op: req.op, ok: true, result: stripUndefined(payload) };
  let text = `${sentence}\n\n${JSON.stringify(body)}`;
  if (envelopeBytes(text) > MAX_DATA_BYTES && req.op === "markets") {
    const slim = (payload as Obj[]).map((m) => ({ key: m.key, status: m.status, exitPriceUsd: m.exitPriceUsd, maxLtvBps: m.maxLtvBps }));
    text = `${sentence}\n\n${JSON.stringify({ op: req.op, ok: true, result: stripUndefined(slim) })}`;
  }
  if (envelopeBytes(text) > MAX_DATA_BYTES) {
    // Last resort: keep the sentence, drop fields from the end until it fits.
    const obj = stripUndefined(payload) as Obj;
    const keys = obj && typeof obj === "object" && !Array.isArray(obj) ? Object.keys(obj) : [];
    while (keys.length && envelopeBytes(text) > MAX_DATA_BYTES) {
      delete obj[keys.pop() as string];
      text = `${sentence}\n\n${JSON.stringify({ op: req.op, ok: true, result: obj })}`;
    }
    if (envelopeBytes(text) > MAX_DATA_BYTES) text = sentence.slice(0, 400);
  }
  return text;
}

export function buildError(req: ParsedRequest): string {
  return `Sorry, I could not answer that just now, the live market data did not come back. Please ask again in a minute.\n\n${JSON.stringify({ op: req.op, ok: false })}`;
}
