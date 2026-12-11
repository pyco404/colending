/**
 * Turns an incoming HCS-10 message into a Colending request.
 * Accepts JSON ({"op":"quote","market":"sauce","collateral":50000,"usdc":200})
 * or plain English ("what is 50000 SAUCE really worth?"). No LLM involved.
 */

export type HcsMarketKey = "hbarx" | "hbar" | "sauce";

export type ParsedRequest =
  | { op: "quote"; market: HcsMarketKey; collateral: number; usdc: number }
  | { op: "assess"; market: HcsMarketKey; collateral?: number }
  | { op: "markets" }
  | { op: "help"; reason?: string };

const MAX_COLLATERAL = 1e12;
const MAX_USDC = 1e9;

function normalizeMarket(raw: unknown): HcsMarketKey | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase().replace(/^\$/, "");
  if (v === "hbarx") return "hbarx";
  if (v === "hbar" || v === "whbar") return "hbar";
  if (v === "sauce") return "sauce";
  return null;
}

function toPositiveNumber(raw: unknown, max: number): number | null {
  const n = typeof raw === "string" ? parseAmount(raw) : typeof raw === "number" ? raw : NaN;
  if (n === null || !Number.isFinite(n) || n <= 0 || n > max) return null;
  return n;
}

/** "50,000" | "50k" | "1.5m" | "2000" -> number */
function parseAmount(text: string): number | null {
  const m = text.trim().toLowerCase().match(/^\$?([0-9][0-9,_]*(?:\.[0-9]+)?)\s*([km])?$/);
  if (!m) return null;
  let n = Number(m[1].replace(/[,_]/g, ""));
  if (m[2] === "k") n *= 1e3;
  if (m[2] === "m") n *= 1e6;
  return Number.isFinite(n) ? n : null;
}

function parseJson(text: string): ParsedRequest | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const op = typeof obj.op === "string" ? obj.op.toLowerCase() : "";

  if (op === "markets") return { op: "markets" };
  if (op === "help") return { op: "help" };

  const market = normalizeMarket(obj.market ?? obj.asset ?? obj.collateralAsset);
  if (op === "quote") {
    const collateral = toPositiveNumber(obj.collateral ?? obj.collateralAmount, MAX_COLLATERAL);
    const usdc = toPositiveNumber(obj.usdc ?? obj.requestedUsdc ?? obj.borrow, MAX_USDC);
    if (!market) return { op: "help", reason: "Tell me the market: hbarx, hbar or sauce." };
    if (!collateral || !usdc) {
      return { op: "help", reason: "A quote needs a positive collateral amount and a USDC amount." };
    }
    return { op: "quote", market, collateral, usdc };
  }
  if (op === "assess") {
    if (!market) return { op: "help", reason: "Tell me the market: hbarx, hbar or sauce." };
    const collateral = toPositiveNumber(obj.collateral ?? obj.collateralAmount, MAX_COLLATERAL);
    return collateral ? { op: "assess", market, collateral } : { op: "assess", market };
  }
  // A JSON object with an unknown op still gets the help text.
  return { op: "help", reason: op ? `I do not know the op "${op}".` : undefined };
}

interface NumberHit {
  value: number;
  start: number;
  end: number;
}

function findNumbers(text: string): NumberHit[] {
  const hits: NumberHit[] = [];
  const re = /\$?\b([0-9][0-9,_]*(?:\.[0-9]+)?)\s*([km]\b)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const value = parseAmount(m[1] + (m[2] ?? ""));
    if (value !== null && value > 0) hits.push({ value, start: m.index, end: m.index + m[0].length });
  }
  return hits;
}

function parseEnglish(text: string): ParsedRequest {
  const lower = text.toLowerCase();
  const marketMatch = lower.match(/\b(hbarx|whbar|hbar|sauce)\b/);
  const market = marketMatch ? normalizeMarket(marketMatch[1]) : null;
  const numbers = findNumbers(lower);

  const wantsMarkets =
    /\b(markets?|rates?|ltvs?|what do you (?:lend|accept)|which (?:assets|collateral)|supported)\b/.test(lower) &&
    !market;
  if (wantsMarkets) return { op: "markets" };
  if (/^\s*(help|\?|hi|hello|hey|gm)\b/.test(lower) && !market) return { op: "help" };

  const wantsLoan = /\b(borrow|loan|lend|quote|credit)\b/.test(lower);
  const usdcIdx = lower.search(/\b(usdc|usd|dollars?)\b|\$/);

  if (wantsLoan && market) {
    // USDC amount: the number nearest the "usdc"/"$" mention; collateral: the number nearest the market name.
    const marketIdx = marketMatch ? lower.indexOf(marketMatch[1]) : -1;
    let usdc: number | null = null;
    let collateral: number | null = null;
    if (numbers.length >= 2 && usdcIdx >= 0) {
      const byUsdc = [...numbers].sort(
        (a, b) => Math.abs(a.start - usdcIdx) - Math.abs(b.start - usdcIdx)
      );
      usdc = byUsdc[0].value;
      const rest = numbers.filter((n) => n !== byUsdc[0]);
      collateral = [...rest].sort(
        (a, b) => Math.abs(a.start - marketIdx) - Math.abs(b.start - marketIdx)
      )[0].value;
    } else if (numbers.length >= 2) {
      collateral = numbers[0].value;
      usdc = numbers[1].value;
    }
    if (collateral && usdc && collateral <= MAX_COLLATERAL && usdc <= MAX_USDC) {
      return { op: "quote", market, collateral, usdc };
    }
    if (numbers.length === 1) {
      return {
        op: "help",
        reason: `For a loan quote I need both amounts, for example "borrow 60 USDC against 2000 ${market.toUpperCase()}".`,
      };
    }
  }

  if (market) {
    const collateral = numbers.find((n) => n.value <= MAX_COLLATERAL)?.value;
    return collateral ? { op: "assess", market, collateral } : { op: "assess", market };
  }

  return { op: "help" };
}

export function parseRequest(raw: string): ParsedRequest {
  const text = (raw ?? "").toString().slice(0, 2000);
  if (!text.trim()) return { op: "help" };
  return parseJson(text) ?? parseEnglish(text);
}

export const HELP_TEXT =
  "I am Colending. I lend USDC on Hedera against HBARX, HBAR and SAUCE at what the collateral would really sell for. Ask me:\n" +
  '1. What collateral is really worth: "what is 50000 SAUCE really worth?" or {"op":"assess","market":"sauce","collateral":50000}\n' +
  '2. Whether a price move is real: "is the HBARX price real?"\n' +
  '3. A loan quote: "borrow 60 USDC against 2000 HBAR" or {"op":"quote","market":"hbar","collateral":2000,"usdc":60}\n' +
  '4. Live markets: "markets" or {"op":"markets"}';
