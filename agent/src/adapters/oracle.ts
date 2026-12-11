import { PublicKey } from "@solana/web3.js";
import { JITO_STAKE_POOL, MarketKey, PYTH_FEED_IDS, PYTH_PUSH_ORACLE } from "@ko-rema/shared";

/** Address of a Pyth sponsored price feed account on Solana (push oracle PDA: shard 0 + feed id). */
export function pythPriceAccount(feedIdHex: string, shard = 0): string {
  const s = Buffer.alloc(2);
  s.writeUInt16LE(shard);
  return PublicKey.findProgramAddressSync([s, Buffer.from(feedIdHex, "hex")], new PublicKey(PYTH_PUSH_ORACLE))[0].toBase58();
}

/** Decodes a Pyth PriceUpdateV2 account (discriminator, write authority, verification level, price message). */
export function parsePythPriceUpdate(data: Buffer): { feedId: string; price: number; conf: number; publishTime: number } {
  const verification = data[40];
  const off = 8 + 32 + (verification === 0 ? 2 : 1);
  const feedId = data.subarray(off, off + 32).toString("hex");
  const price = Number(data.readBigInt64LE(off + 32));
  const conf = Number(data.readBigUInt64LE(off + 40));
  const expo = data.readInt32LE(off + 48);
  const publishTime = Number(data.readBigInt64LE(off + 52));
  return { feedId, price: price * 10 ** expo, conf: conf * 10 ** expo, publishTime };
}

export interface OraclePriceReading {
  priceUsd: number;
  source: string;
  updatedAt: number;
  /** True only while the Bonzo replay has just written a price to the devnet replay feed. */
  replayActive: boolean;
  /** True when at least one centralized exchange price is in the reading (not only on-chain/aggregated feeds). */
  dexIndependent: boolean;
  /** Each source's price, and how far apart the highest and lowest are. */
  sources?: Array<{ name: string; usd: number }>;
  sourceSpreadBps?: number;
}

/** Reads the devnet replay feed (the Market account's replay price). */
export interface ReplayFeedReader {
  readReplayFeed(marketKey: MarketKey): Promise<{ priceUsd: number; ageSeconds: number } | null>;
}

/** How long a fresh replay feed write counts as an active attack replay. */
export const REPLAY_WINDOW_SECONDS = 5 * 60;

/** Prices older than these are never used. */
const MAX_AGE_LIVE_MS = 2 * 60_000; // exchange spot tickers and Pyth
const MAX_AGE_RATE_MS = 6 * 3600_000; // Jito stake pool rate (changes once per epoch)
const MAX_AGE_AGGREGATE_S = 30 * 60; // aggregator fallback (DefiLlama / CoinGecko)
const PYTH_MAX_AGE_S = 120;

const AGGREGATOR_IDS: Record<MarketKey, string> = {
  sol: "solana",
  jitosol: "jito-staked-sol",
  jup: "jupiter-exchange-solana",
  orca: "orca",
};

type Quote = { name: string; usd: number };

const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Exchange spot tickers per base asset (jitoSOL is priced from SOL x the stake pool rate). */
const EXCHANGE_LOADERS: Record<"sol" | "jup" | "orca", Array<[string, string, (j: any) => number]>> = {
  sol: [
    ["Coinbase", "https://api.coinbase.com/v2/prices/SOL-USD/spot", (j) => Number(j?.data?.amount)],
    ["KuCoin", "https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOL-USDT", (j) => Number(j?.data?.price)],
  ],
  jup: [
    ["Gate", "https://api.gateio.ws/api/v4/spot/tickers?currency_pair=JUP_USDT", (j) => Number(j?.[0]?.last)],
    ["MEXC", "https://api.mexc.com/api/v3/ticker/price?symbol=JUPUSDT", (j) => Number(j?.price)],
  ],
  orca: [
    ["Gate", "https://api.gateio.ws/api/v4/spot/tickers?currency_pair=ORCA_USDT", (j) => Number(j?.[0]?.last)],
    ["MEXC", "https://api.mexc.com/api/v3/ticker/price?symbol=ORCAUSDT", (j) => Number(j?.price)],
  ],
};

/**
 * Oracle price for a market: the LOWEST of the Pyth feed and the exchange spot prices.
 *
 * - SOL, JUP, ORCA: lowest of Pyth (its price feed account on Solana) and two exchange tickers.
 * - jitoSOL: that lowest SOL price times Jito's stake pool rate (SOL per jitoSOL, read from the
 *   mainnet stake pool account), i.e. its redemption value.
 * A lender takes the lowest source, not the median: to inflate a lowest-of price an attacker has to
 * push every source. Only if every source is down does it fall back to the DefiLlama aggregate.
 *
 * Attack replay: on devnet the Market account's replay price plays the role of the feed Bonzo
 * trusted. It is only used for REPLAY_WINDOW_SECONDS after the replay writes to it.
 */
export class OracleAdapter {
  private readonly cache = new Map<string, { at: number; value: number }>();

  constructor(
    private readonly mainnetRpcUrl: string,
    private readonly replayFeed?: ReplayFeedReader
  ) {}

  async getPrice(marketKey: MarketKey): Promise<OraclePriceReading> {
    const replay = await this.readActiveReplay(marketKey);
    if (replay) return replay;
    return this.getIndependentPrice(marketKey);
  }

  private async readActiveReplay(marketKey: MarketKey): Promise<OraclePriceReading | null> {
    if (!this.replayFeed) return null;
    try {
      const r = await this.replayFeed.readReplayFeed(marketKey);
      if (r && r.priceUsd > 0 && r.ageSeconds >= 0 && r.ageSeconds <= REPLAY_WINDOW_SECONDS) {
        return {
          priceUsd: r.priceUsd,
          source: `Attack replay feed (devnet market account, written ${r.ageSeconds}s ago)`,
          updatedAt: Math.floor(Date.now() / 1000) - r.ageSeconds,
          replayActive: true,
          dexIndependent: false,
        };
      }
    } catch {
      // Replay feed unreadable: fall through to the independent feed.
    }
    return null;
  }

  /** Cached fetch of one number; serves the cached value only while it is younger than maxAgeMs. */
  private async cached(key: string, maxAgeMs: number, fresh: number, load: () => Promise<number>): Promise<number> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < fresh) return hit.value;
    try {
      const value = await load();
      if (!valid(value)) throw new Error(`${key} returned no price`);
      this.cache.set(key, { at: Date.now(), value });
      return value;
    } catch (err) {
      if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
      throw err;
    }
  }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(8_000),
      headers: { accept: "application/json", "user-agent": "colending-agent/1.0", ...(init?.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return (await res.json()) as T;
  }

  /**
   * Pyth price from its Solana price feed account on mainnet (the pull oracle's sponsored feed,
   * written by Pyth's receiver program), read over RPC. Refused when older than PYTH_MAX_AGE_S.
   * (Pyth's public Hermes HTTP API now requires an API key; the on-chain account does not.)
   */
  private async pyth(marketKey: MarketKey): Promise<number> {
    return this.cached(`pyth:${marketKey}`, MAX_AGE_LIVE_MS, 10_000, async () => {
      const account = pythPriceAccount(PYTH_FEED_IDS[marketKey]);
      const j = await this.json<{ result?: { value?: { data?: [string, string] } | null } }>(this.mainnetRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [account, { encoding: "base64" }] }),
      });
      const b64 = j.result?.value?.data?.[0];
      if (!b64) throw new Error("Pyth price account unreadable");
      const p = parsePythPriceUpdate(Buffer.from(b64, "base64"));
      if (p.feedId !== PYTH_FEED_IDS[marketKey]) throw new Error("Pyth account holds another feed");
      if (Math.floor(Date.now() / 1000) - p.publishTime > PYTH_MAX_AGE_S) throw new Error("Pyth price is stale");
      return p.price;
    });
  }

  private async exchangeQuotes(base: "sol" | "jup" | "orca"): Promise<Quote[]> {
    const results = await Promise.all(
      EXCHANGE_LOADERS[base].map(async ([name, url, pick]) => {
        try {
          return { name, usd: await this.cached(`${base}:${name}`, MAX_AGE_LIVE_MS, 20_000, async () => pick(await this.json(url))) };
        } catch {
          return null;
        }
      })
    );
    return results.filter((r): r is Quote => r !== null && valid(r.usd));
  }

  /** Pyth plus exchange tickers for one base asset. */
  private async liveQuotes(base: "sol" | "jup" | "orca"): Promise<Quote[]> {
    const [pyth, cex] = await Promise.all([this.pyth(base).catch(() => null), this.exchangeQuotes(base)]);
    return [...(valid(pyth) ? [{ name: "Pyth", usd: pyth }] : []), ...cex];
  }

  /** SOL per jitoSOL from Jito's stake pool account on mainnet (total_lamports / pool_token_supply). */
  async jitoRate(): Promise<number> {
    return this.cached("jito:rate", MAX_AGE_RATE_MS, 30 * 60_000, async () => {
      const j = await this.json<{ result?: { value?: { data?: [string, string] } } }>(this.mainnetRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [JITO_STAKE_POOL, { encoding: "base64" }] }),
      });
      const b64 = j.result?.value?.data?.[0];
      if (!b64) throw new Error("Jito stake pool account unreadable");
      const buf = Buffer.from(b64, "base64");
      // SPL stake pool layout: account_type(1) + 3 keys + bump(1) + 5 keys, then total_lamports, pool_token_supply.
      const totalLamports = Number(buf.readBigUInt64LE(258));
      const supply = Number(buf.readBigUInt64LE(266));
      return supply > 0 ? totalLamports / supply : NaN;
    });
  }

  private async aggregatorFallback(marketKey: MarketKey): Promise<OraclePriceReading> {
    const id = AGGREGATOR_IDS[marketKey];
    const j = await this.json<{ coins?: Record<string, { price?: number; timestamp?: number }> }>(
      `https://coins.llama.fi/prices/current/coingecko:${id}`
    );
    const c = j.coins?.[`coingecko:${id}`];
    const now = Math.floor(Date.now() / 1000);
    if (!c || !valid(c.price)) throw new Error(`No price available for ${marketKey}`);
    if (c.timestamp && now - c.timestamp > MAX_AGE_AGGREGATE_S) {
      throw new Error(`Only a stale price is available for ${marketKey}`);
    }
    return {
      priceUsd: c.price,
      source: `Fallback: DefiLlama aggregate (${id}), may include Solana DEX volume`,
      updatedAt: c.timestamp ?? now,
      replayActive: false,
      dexIndependent: false,
    };
  }

  private spreadBps(vals: number[]): number {
    return Math.round(((Math.max(...vals) - Math.min(...vals)) / Math.min(...vals)) * 10_000);
  }

  async getIndependentPrice(marketKey: MarketKey): Promise<OraclePriceReading> {
    const now = Math.floor(Date.now() / 1000);

    if (marketKey !== "jitosol") {
      const quotes = await this.liveQuotes(marketKey);
      if (quotes.length > 0) {
        const vals = quotes.map((q) => q.usd);
        return {
          priceUsd: Math.min(...vals),
          source: `Lowest of ${quotes.map((q) => q.name).join(", ")}`,
          updatedAt: now,
          replayActive: false,
          dexIndependent: quotes.some((q) => q.name !== "Pyth"),
          sources: quotes,
          sourceSpreadBps: this.spreadBps(vals),
        };
      }
      return this.aggregatorFallback(marketKey);
    }

    // jitoSOL = lowest SOL price x Jito stake pool rate (its redemption value).
    const [solQuotes, rate] = await Promise.all([this.liveQuotes("sol"), this.jitoRate().catch(() => null)]);
    if (solQuotes.length > 0 && valid(rate)) {
      const vals = solQuotes.map((q) => q.usd);
      return {
        priceUsd: Math.min(...vals) * rate,
        source: `Lowest SOL (${solQuotes.map((q) => q.name).join(", ")}) x Jito stake pool rate ${rate.toFixed(4)} SOL per jitoSOL`,
        updatedAt: now,
        replayActive: false,
        dexIndependent: solQuotes.some((q) => q.name !== "Pyth"),
        sources: [...solQuotes, { name: "Jito SOL per jitoSOL", usd: rate }],
        sourceSpreadBps: this.spreadBps(vals),
      };
    }
    return this.aggregatorFallback(marketKey);
  }
}
