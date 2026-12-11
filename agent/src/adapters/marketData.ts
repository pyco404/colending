import { MarketKey, MarketSnapshot, MarketStatus, OrderbookTelemetry } from "@ko-rema/shared";
import { AgentConfig, MarketDefinition } from "../config/env.js";
import {
  computeExitQuote,
  computeLiquidationCapacityUsdc,
  evaluateLoanRequest,
  MIN_OPENING_HEALTH,
  OrderbookLevel,
} from "../math/valuation.js";
import { AttackCostReport, AttackCostService } from "./attackCost.js";
import { ExchangeBookAdapter } from "./exchangeBook.js";
import { JupiterQuoteAdapter, QuoteSample } from "./jupiter.js";
import { OracleAdapter } from "./oracle.js";

export interface PauseReader {
  fetchMarketPaused(marketKey: MarketKey): Promise<boolean | null>;
}

export interface LiveMarketState {
  def: MarketDefinition;
  paused: boolean;
  oraclePriceUsd: number;
  oracleSource: string;
  oracleReplayActive: boolean;
  /** Sell price per token from the smallest real Jupiter quote. */
  v2SpotPriceUsd: number;
  /** USDC Jupiter can recover inside the slippage cap (informational depth). */
  v2ReserveUsdc: number;
  v2RouteDescription: string;
  /** Lending exit order book levels. Empty on Solana: the exit is Jupiter's routes, already in the curve. */
  v3Bids: OrderbookLevel[];
  v3Telemetry: OrderbookTelemetry;
  /** Real Jupiter quotes this curve is built from (mainnet). */
  quoteSamples: QuoteSample[];
  /** Live cost to fake this market's price (oracle books + pools) to the break-even point. */
  attackCost: AttackCostReport | null;
  quoteV2AtSize: (size: number) => number;
  snapshot: MarketSnapshot;
}

/** Collateral size each market's snapshot is priced at (about $500 to $1,000 of each). */
export const REFERENCE_COLLATERAL: Record<MarketKey, number> = {
  sol: 10,
  jitosol: 10,
  jup: 3_000,
  orca: 600,
};

/**
 * Live market state for one collateral market.
 * Oracle: Pyth and exchange spot prices (lowest of), or the devnet replay feed only during an active replay.
 * Exit: real Jupiter quotes on Solana mainnet (ladder of sizes plus any exact sizes asked for).
 * Pause state: read from the Market account on chain, so it survives agent restarts.
 */
export class MarketDataService {
  private readonly pausedMarkets = new Map<MarketKey, boolean>();

  constructor(
    private readonly config: AgentConfig,
    private readonly jupiter: JupiterQuoteAdapter,
    private readonly books: ExchangeBookAdapter,
    private readonly oracle: OracleAdapter,
    private readonly pauseReader?: PauseReader,
    private readonly attackCostService?: AttackCostService
  ) {}

  /** Break-even inflation for a loan at this market's LTV ceiling: 1 / maxLTV - 1. */
  ltvCeilingBps(marketKey: MarketKey): number {
    const def = this.config.markets[marketKey];
    return Math.min(
      this.config.risk.baseLtvBps,
      Math.floor(def.liquidationThresholdBps / (this.config.risk.minOpeningHealth ?? MIN_OPENING_HEALTH))
    );
  }

  private async loadAttackCost(marketKey: MarketKey): Promise<AttackCostReport | null> {
    if (!this.attackCostService) return null;
    try {
      const targetRise = 10_000 / this.ltvCeilingBps(marketKey) - 1;
      return await this.attackCostService.getReport(marketKey, targetRise);
    } catch (err) {
      console.error(`[colending/attack-cost] ${marketKey} unavailable:`, err);
      return null;
    }
  }

  setPaused(marketKey: MarketKey, paused: boolean): void {
    this.pausedMarkets.set(marketKey, paused);
  }

  isPaused(marketKey: MarketKey): boolean {
    return this.pausedMarkets.get(marketKey) ?? false;
  }

  private async refreshPaused(marketKey: MarketKey): Promise<void> {
    if (!this.pauseReader) return;
    const onChain = await this.pauseReader.fetchMarketPaused(marketKey);
    if (onChain !== null) this.pausedMarkets.set(marketKey, onChain);
  }

  /**
   * @param opts.cleanOracle read the independent price even while an attack replay is writing to the
   *   devnet replay feed (the scenario lab always starts from clean prices).
   */
  async loadMarketState(
    marketKey: MarketKey,
    exactSizes: number[] = [],
    opts: { cleanOracle?: boolean } = {}
  ): Promise<LiveMarketState> {
    const def = this.config.markets[marketKey];
    const referenceCollateral = REFERENCE_COLLATERAL[marketKey];

    const [oracleReading, telemetry, , attackCost, cleanPrice] = await Promise.all([
      opts.cleanOracle ? this.oracle.getIndependentPrice(marketKey) : this.oracle.getPrice(marketKey),
      this.books.telemetry(marketKey),
      this.refreshPaused(marketKey),
      this.loadAttackCost(marketKey),
      // Quote sizes are set from a real price, never from a replayed fake one.
      this.oracle.getIndependentPrice(marketKey).then((r) => r.priceUsd).catch(() => 0),
    ]);

    const quoted = await this.jupiter.buildQuotedCurve(
      marketKey,
      cleanPrice || oracleReading.priceUsd,
      [referenceCollateral, ...exactSizes],
      referenceCollateral
    );
    const quoteV2AtSize = quoted.curve;
    const routeDescription = quoted.routeDescription;
    const v3Bids: OrderbookLevel[] = [];

    const sampleDecision = evaluateLoanRequest({
      marketKey,
      collateralSymbol: def.symbol,
      collateralAmount: referenceCollateral,
      requestedUsdc: 50,
      oraclePriceUsd: oracleReading.priceUsd,
      marketPaused: this.isPaused(marketKey),
      risk: {
        ...this.config.risk,
        hardCapUsdc: def.hardCapUsdc,
        liquidationThresholdBps: def.liquidationThresholdBps,
      },
      quoteV2AtSize,
      v3Bids,
      v2RouteDescription: routeDescription,
      attackCostUsdc: attackCost?.totalCostUsd,
    });

    const exitQuote = computeExitQuote(quoteV2AtSize, v3Bids, referenceCollateral, routeDescription);
    const capacity = computeLiquidationCapacityUsdc(quoteV2AtSize, v3Bids, this.config.risk.maxSlippageBps, referenceCollateral);

    const status: MarketStatus =
      this.isPaused(marketKey) || sampleDecision.manipulationFlagged
        ? "paused"
        : sampleDecision.effectiveLtvBps < this.ltvCeilingBps(marketKey) - 300
          ? "tightened"
          : "active";

    const snapshot: MarketSnapshot = {
      key: def.key,
      symbol: def.symbol,
      mainnetMint: def.mainnetMint,
      mint: def.mint,
      decimals: def.decimals,
      account: def.account,
      status,
      oraclePriceUsd: oracleReading.priceUsd,
      oracleSource: oracleReading.source,
      exitPriceUsd: exitQuote.effectiveExitPriceUsd,
      exitQuoteSource: routeDescription,
      haircutBps: sampleDecision.haircutBps,
      spotDivergenceBps: sampleDecision.spotDivergenceBps,
      maxLtvBps: sampleDecision.effectiveLtvBps,
      liquidationCapacityUsdc: capacity.capacityUsdc,
      maxLoanCapUsdc: def.hardCapUsdc,
      v2DepthUsdc: capacity.capacityUsdc,
      v3BidDepthUsdc: telemetry.bidDepthUsdc,
      attackCostUsd: attackCost?.totalCostUsd,
      attackCostIsLowerBound: attackCost?.isLowerBound,
      orderbookTelemetry: telemetry,
      updatedAt: new Date().toISOString(),
    };

    return {
      def,
      paused: this.isPaused(marketKey),
      oraclePriceUsd: oracleReading.priceUsd,
      oracleSource: oracleReading.source,
      oracleReplayActive: oracleReading.replayActive,
      v2SpotPriceUsd: quoted.spotPriceUsd,
      v2ReserveUsdc: capacity.capacityUsdc,
      v2RouteDescription: routeDescription,
      v3Bids,
      v3Telemetry: telemetry,
      quoteSamples: quoted.samples,
      attackCost,
      quoteV2AtSize,
      snapshot,
    };
  }
}
