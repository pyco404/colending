import { MarketKey, SOLANA_MAINNET_MINTS, SOLANA_MARKETS } from "@ko-rema/shared";

export interface QuoteSample {
  size: number;
  usdcOut: number;
  route: string;
}

export interface QuotedCurve {
  samples: QuoteSample[];
  /** USDC out for any size, interpolated between real Jupiter quotes; flat past the deepest quote. */
  curve: (collateralSize: number) => number;
  source: "jupiter";
  /** Smallest quote's price per token (fees included). */
  spotPriceUsd: number;
  /** Route of the reference-size quote. */
  routeDescription: string;
}

interface JupiterQuote {
  inAmount: string;
  outAmount: string;
  priceImpactPct?: string;
  routePlan?: Array<{ percent?: number; swapInfo?: { label?: string } }>;
}

/** USD sizes sampled on every curve refresh (converted to tokens at the reference price). */
const SAMPLE_USD_SIZES = [20, 250, 2_500, 25_000, 100_000, 400_000, 1_500_000];
const CURVE_TTL_MS = 60_000;

/**
 * Real sell quotes from Jupiter's quote API on Solana mainnet (every DEX Jupiter routes through),
 * for the exact size asked. Used for pricing even when loans run on devnet. Never swaps.
 *
 * The lite API is rate limited, so requests go through a small queue and back off on HTTP 429.
 */
export class JupiterQuoteAdapter {
  private readonly curveCache = new Map<MarketKey, { at: number; samples: QuoteSample[] }>();
  private queue: Promise<void> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(
    private readonly quoteUrl: string,
    private readonly minSpacingMs = 220
  ) {}

  private async throttled<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + this.minSpacingMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastRequestAt = Date.now();
    });
    this.queue = run.catch(() => undefined);
    await run;
    return fn();
  }

  /** One Jupiter ExactIn quote. Null when no route can fill it. */
  async quote(inputMint: string, outputMint: string, amountRaw: bigint): Promise<{ outAmount: bigint; route: string; priceImpactPct: number } | null> {
    if (amountRaw <= 0n) return null;
    const url = `${this.quoteUrl}?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw.toString()}&slippageBps=50&swapMode=ExactIn`;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await this.throttled(() =>
        fetch(url, { signal: AbortSignal.timeout(12_000), headers: { accept: "application/json" } })
      ).catch(() => null);
      if (!res) continue;
      if (res.status === 429) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      if (res.status === 400 || res.status === 404) return null; // no route
      if (!res.ok) continue;
      const q = (await res.json()) as JupiterQuote & { error?: string };
      if (q.error || !q.outAmount) return null;
      const labels = (q.routePlan ?? [])
        .map((r) => `${r.swapInfo?.label ?? "pool"}${r.percent && r.percent < 100 ? ` ${r.percent}%` : ""}`)
        .filter(Boolean);
      return {
        outAmount: BigInt(q.outAmount),
        route: `Jupiter: ${Array.from(new Set(labels)).join(" + ") || "best route"}`,
        priceImpactPct: Number(q.priceImpactPct ?? 0),
      };
    }
    throw new Error("Jupiter quote API is not answering right now");
  }

  /** USDC out for selling `size` tokens of this market on mainnet. */
  async sellToUsdc(marketKey: MarketKey, size: number): Promise<QuoteSample | null> {
    if (!(size > 0)) return null;
    const info = SOLANA_MARKETS[marketKey];
    const raw = BigInt(Math.floor(size * 10 ** info.decimals));
    const q = await this.quote(info.mainnetMint, SOLANA_MAINNET_MINTS.usdc, raw);
    if (!q || q.outAmount <= 0n) return null;
    return { size, usdcOut: Number(q.outAmount) / 1e6, route: q.route };
  }

  /** Tokens received for spending `usd` USDC on this market's token (used for the cost to pump it). */
  async buyWithUsdc(marketKey: MarketKey, usd: number): Promise<number | null> {
    const info = SOLANA_MARKETS[marketKey];
    const q = await this.quote(SOLANA_MAINNET_MINTS.usdc, info.mainnetMint, BigInt(Math.floor(usd * 1e6)));
    return q ? Number(q.outAmount) / 10 ** info.decimals : null;
  }

  /**
   * Builds the sell curve from real Jupiter quotes at a ladder of sizes, plus the exact sizes passed
   * in (for example the borrower's collateral amount).
   */
  async buildQuotedCurve(
    marketKey: MarketKey,
    referencePriceUsd: number,
    exactSizes: number[] = [],
    referenceSize?: number
  ): Promise<QuotedCurve> {
    let ladder: QuoteSample[];
    const cached = this.curveCache.get(marketKey);
    if (cached && Date.now() - cached.at < CURVE_TTL_MS) {
      ladder = cached.samples;
    } else {
      if (!(referencePriceUsd > 0)) throw new Error(`No reference price to size Jupiter quotes for ${marketKey}`);
      ladder = [];
      for (const usd of SAMPLE_USD_SIZES) {
        const q = await this.sellToUsdc(marketKey, usd / referencePriceUsd);
        if (!q) break;
        ladder.push(q);
      }
      if (ladder.length === 0) {
        if (!cached) throw new Error(`Jupiter returned no sell quote for ${marketKey}`);
        ladder = cached.samples;
      } else {
        this.curveCache.set(marketKey, { at: Date.now(), samples: ladder });
      }
    }

    const extra: QuoteSample[] = [];
    for (const s of exactSizes.filter((x) => x > 0)) {
      const q = await this.sellToUsdc(marketKey, s);
      if (q) extra.push(q);
    }

    const samples = [...ladder, ...extra].map((x) => ({ ...x })).sort((a, b) => a.size - b.size);
    // Keep the curve monotone non-decreasing in output.
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].usdcOut < samples[i - 1].usdcOut) samples[i].usdcOut = samples[i - 1].usdcOut;
    }

    const curve = (size: number): number => {
      if (!(size > 0) || samples.length === 0) return 0;
      const first = samples[0];
      if (size <= first.size) return (first.usdcOut / first.size) * size;
      for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1];
        const b = samples[i];
        if (size <= b.size) {
          const t = (size - a.size) / (b.size - a.size || 1);
          return a.usdcOut + t * (b.usdcOut - a.usdcOut);
        }
      }
      // Past the deepest quote: assume no extra USDC can be recovered.
      return samples[samples.length - 1].usdcOut;
    };

    const smallest = samples[0];
    const ref =
      (referenceSize !== undefined ? samples.find((s) => Math.abs(s.size - referenceSize) < 1e-9) : undefined) ??
      samples[Math.min(1, samples.length - 1)];
    return {
      samples,
      curve,
      source: "jupiter",
      spotPriceUsd: smallest ? smallest.usdcOut / smallest.size : 0,
      routeDescription: ref?.route ?? "Jupiter",
    };
  }
}
