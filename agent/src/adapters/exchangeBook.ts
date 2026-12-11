import { MarketKey, OrderbookTelemetry } from "@ko-rema/shared";

/**
 * Order book telemetry the AI reads (depth near the mid, skew, spread, recent trades), from the
 * exchange book the market's oracle reads first. On Hedera this came from SaucerSwap's on-chain
 * order book; Solana's lending exit is Jupiter's AMM routes, so the closest live book is the
 * exchange's. It is evidence for the AI only: it never sets how much the collateral sells for.
 */

interface BookSource {
  label: string;
  book: () => Promise<{ bids: Array<[number, number]>; asks: Array<[number, number]> }>;
  trades: () => Promise<Array<{ at: number; price: number; size: number }>>;
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { accept: "application/json", "user-agent": "colending-agent/1.0" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return (await res.json()) as T;
}

const rows = (r: unknown) => (Array.isArray(r) ? r : []).map((x) => [Number((x as string[])[0]), Number((x as string[])[1])] as [number, number]);

const coinbaseSol = (label: string): BookSource => ({
  label,
  book: async () => {
    const j = await getJson<{ bids: string[][]; asks: string[][] }>("https://api.exchange.coinbase.com/products/SOL-USD/book?level=2");
    return { bids: rows(j.bids), asks: rows(j.asks) };
  },
  trades: async () =>
    (await getJson<Array<{ time: string; price: string; size: string }>>("https://api.exchange.coinbase.com/products/SOL-USD/trades?limit=100")).map((t) => ({
      at: Date.parse(t.time),
      price: Number(t.price),
      size: Number(t.size),
    })),
});

const gate = (pair: string): BookSource => ({
  label: `Gate ${pair.replace("_", "-")}`,
  book: async () => {
    const j = await getJson<{ bids: string[][]; asks: string[][] }>(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${pair}&limit=100`);
    return { bids: rows(j.bids), asks: rows(j.asks) };
  },
  trades: async () =>
    (await getJson<Array<{ create_time_ms: string; price: string; amount: string }>>(`https://api.gateio.ws/api/v4/spot/trades?currency_pair=${pair}&limit=100`)).map((t) => ({
      at: Number(t.create_time_ms),
      price: Number(t.price),
      size: Number(t.amount),
    })),
});

const SOURCES: Record<MarketKey, BookSource> = {
  sol: coinbaseSol("Coinbase SOL-USD"),
  jitosol: coinbaseSol("Coinbase SOL-USD (jitoSOL is priced off SOL)"),
  jup: gate("JUP_USDT"),
  orca: gate("ORCA_USDT"),
};

const EMPTY: OrderbookTelemetry = {
  orderbookId: null,
  bidDepthUsdc: 0,
  askDepthUsdc: 0,
  bidAskSkew: 0,
  spreadBps: 0,
  recentTradeCount: 0,
  recentVolumeUsdc: 0,
};

/** Depth within this distance of the mid counts toward bid / ask depth. */
const DEPTH_BAND = 0.02;
const TRADE_WINDOW_MS = 15 * 60_000;

export class ExchangeBookAdapter {
  private readonly cache = new Map<MarketKey, { at: number; t: OrderbookTelemetry }>();

  async telemetry(marketKey: MarketKey): Promise<OrderbookTelemetry> {
    const hit = this.cache.get(marketKey);
    if (hit && Date.now() - hit.at < 30_000) return hit.t;
    const src = SOURCES[marketKey];
    try {
      const [book, trades] = await Promise.all([src.book(), src.trades().catch(() => [])]);
      const bestBid = Math.max(0, ...book.bids.map((b) => b[0]));
      const bestAsk = Math.min(...book.asks.map((a) => a[0]).filter((p) => p > 0));
      if (!(bestBid > 0) || !Number.isFinite(bestAsk)) return EMPTY;
      const mid = (bestBid + bestAsk) / 2;
      const bidDepth = book.bids.filter(([p]) => p >= mid * (1 - DEPTH_BAND)).reduce((s, [p, q]) => s + p * q, 0);
      const askDepth = book.asks.filter(([p]) => p <= mid * (1 + DEPTH_BAND)).reduce((s, [p, q]) => s + p * q, 0);
      const recent = trades.filter((t) => Date.now() - t.at <= TRADE_WINDOW_MS);
      const t: OrderbookTelemetry = {
        orderbookId: src.label,
        bidDepthUsdc: Math.round(bidDepth),
        askDepthUsdc: Math.round(askDepth),
        bidAskSkew: bidDepth + askDepth > 0 ? Math.round(((bidDepth - askDepth) / (bidDepth + askDepth)) * 1000) / 1000 : 0,
        spreadBps: Math.round(((bestAsk - bestBid) / mid) * 10_000),
        recentTradeCount: recent.length,
        recentVolumeUsdc: Math.round(recent.reduce((s, x) => s + x.price * x.size, 0)),
      };
      this.cache.set(marketKey, { at: Date.now(), t });
      return t;
    } catch {
      return hit?.t ?? EMPTY;
    }
  }
}
