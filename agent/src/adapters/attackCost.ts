import { MarketKey } from "@ko-rema/shared";
import { JupiterQuoteAdapter } from "./jupiter.js";

/**
 * Cost to fake a collateral price.
 *
 * To steal from a lender with inflated collateral, an attacker has to raise BOTH prices Colending
 * looks at: the oracle (Pyth and the exchange order books) and the Solana pools Jupiter sells into.
 * This measures what that costs right now, from live data:
 * - Pools: real Jupiter buy quotes on mainnet, searching for the buy size that pushes the marginal
 *   price (USDC per token at the edge of the trade) up by the target. Jupiter routes across every
 *   pool, so this is the cost to push all of them at once, as arbitrage would force.
 * - Oracle: the live ask side of each exchange order book the oracle reads. The oracle takes the
 *   LOWEST source, so every book has to be pushed. Pyth aggregates publishers who watch these same
 *   venues, so pushing it costs at least as much as the books and pools below.
 * The target is the break-even inflation for a loan at the market's max LTV: at LTV L, faking the
 * price up by (1/L - 1) is the point where the loan is worth more than the real collateral.
 */

export interface VenueCost {
  venue: string;
  costUsd: number;
  /** False when the visible book ran out before the target; the cost is then a lower bound. */
  reachedTarget: boolean;
}

export interface AttackCostReport {
  marketKey: MarketKey;
  targetRisePct: number;
  totalCostUsd: number;
  isLowerBound: boolean;
  pool: VenueCost;
  books: VenueCost[];
  computedAt: string;
}

type Book = Array<[number, number]>;

const asks = (rows: unknown): Book =>
  (Array.isArray(rows) ? rows : []).map((r) => [Number((r as string[])[0]), Number((r as string[])[1])] as [number, number]);

const SOL_BOOKS = [
  { venue: "Coinbase SOL-USD", load: async () => asks((await getJson<{ asks: string[][] }>("https://api.exchange.coinbase.com/products/SOL-USD/book?level=2")).asks) },
  { venue: "KuCoin SOL-USDT", load: async () => asks((await getJson<{ data?: { asks?: string[][] } }>("https://api.kucoin.com/api/v1/market/orderbook/level2_100?symbol=SOL-USDT")).data?.asks) },
];
const gateMexc = (pair: string, sym: string) => [
  { venue: `Gate ${pair}`, load: async () => asks((await getJson<{ asks: string[][] }>(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${pair.replace("-", "_")}&limit=100`)).asks) },
  { venue: `MEXC ${pair}`, load: async () => asks((await getJson<{ asks: string[][] }>(`https://api.mexc.com/api/v3/depth?symbol=${sym}&limit=1000`)).asks) },
];

/** The exchange books each market's oracle reads. jitoSOL's oracle is SOL x the Jito rate, so it is SOL's books. */
const BOOKS: Record<MarketKey, Array<{ venue: string; load: () => Promise<Book> }>> = {
  sol: SOL_BOOKS,
  jitosol: SOL_BOOKS,
  jup: gateMexc("JUP-USDT", "JUPUSDT"),
  orca: gateMexc("ORCA-USDT", "ORCAUSDT"),
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/json", "user-agent": "colending-agent/1.0" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return (await res.json()) as T;
}

/** USD needed to walk the ask side up by `rise` (0.6 = +60%). */
export function bookCostToRise(book: Book, rise: number): { costUsd: number; reachedTarget: boolean } {
  const sorted = book.filter(([p, q]) => p > 0 && q > 0).sort((a, b) => a[0] - b[0]);
  if (sorted.length === 0) return { costUsd: 0, reachedTarget: false };
  const target = sorted[0][0] * (1 + rise);
  let cost = 0;
  for (const [p, q] of sorted) {
    if (p >= target) return { costUsd: cost, reachedTarget: true };
    cost += p * q;
  }
  return { costUsd: cost, reachedTarget: false };
}

const CACHE_MS = 10 * 60_000;

export class AttackCostService {
  private readonly cache = new Map<string, { at: number; report: AttackCostReport }>();
  private readonly inFlight = new Map<string, Promise<AttackCostReport>>();

  constructor(private readonly jupiter: JupiterQuoteAdapter) {}

  /**
   * USD to push the pools' marginal price up by `rise`, buying the token with USDC through Jupiter.
   * The marginal price at buy size X is read from two quotes, X and X x 1.02.
   */
  private async poolCost(marketKey: MarketKey, rise: number, label: string): Promise<VenueCost> {
    const base = await this.jupiter.buyWithUsdc(marketKey, 10);
    if (!base || base <= 0) return { venue: label, costUsd: 0, reachedTarget: false };
    const spotTokensPerUsd = base / 10;
    const riseAt = async (usd: number): Promise<number | null> => {
      const [a, b] = [await this.jupiter.buyWithUsdc(marketKey, usd), await this.jupiter.buyWithUsdc(marketKey, usd * 1.02)];
      if (a === null || b === null || b <= a) return null;
      const marginalTokensPerUsd = (b - a) / (usd * 0.02);
      return spotTokensPerUsd / marginalTokensPerUsd - 1;
    };

    // Grow until the move reaches the target, then bisect.
    let lo = 100;
    let hi = 100;
    let reached = false;
    for (let i = 0; i < 16; i++) {
      const r = await riseAt(hi);
      if (r === null) break; // no route at this size: the cost is at least `lo`
      if (r >= rise) {
        reached = true;
        break;
      }
      lo = hi;
      hi *= 2.5;
      if (hi > 60_000_000) break;
    }
    if (!reached) return { venue: label, costUsd: Math.round(lo), reachedTarget: false };
    for (let i = 0; i < 7; i++) {
      const mid = (lo + hi) / 2;
      const r = await riseAt(mid);
      if (r !== null && r >= rise) hi = mid;
      else lo = mid;
    }
    return { venue: label, costUsd: Math.round(hi), reachedTarget: true };
  }

  async getReport(marketKey: MarketKey, targetRise: number): Promise<AttackCostReport> {
    const key = `${marketKey}:${targetRise.toFixed(3)}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.report;
    const running = this.inFlight.get(key);
    if (running) return running;

    const work = (async () => {
      const [pool, books] = await Promise.all([
        this.poolCost(marketKey, targetRise, `Solana pools via Jupiter (${marketKey.toUpperCase()}/USDC)`),
        Promise.all(
          BOOKS[marketKey].map(async ({ venue, load }) => {
            try {
              const r = bookCostToRise(await load(), targetRise);
              return { venue, costUsd: Math.round(r.costUsd), reachedTarget: r.reachedTarget };
            } catch {
              return { venue, costUsd: 0, reachedTarget: false };
            }
          })
        ),
      ]);
      const report: AttackCostReport = {
        marketKey,
        targetRisePct: Math.round(targetRise * 1000) / 10,
        totalCostUsd: pool.costUsd + books.reduce((s, b) => s + b.costUsd, 0),
        isLowerBound: !pool.reachedTarget || books.some((b) => !b.reachedTarget),
        pool,
        books,
        computedAt: new Date().toISOString(),
      };
      this.cache.set(key, { at: Date.now(), report });
      return report;
    })().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }
}
