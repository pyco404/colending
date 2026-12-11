import express from "express";
import cors from "cors";
import { isMarketKey, MARKET_KEYS, MarketKey, PYTH_FEED_IDS, SOLANA_MAINNET_MINTS, solscanUrl } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { MarketDataService } from "../adapters/marketData.js";
import { StrategyAgent } from "../adapters/strategyAgent.js";
import { computeExitQuote } from "../math/valuation.js";
import { UnderwritingLoop, UserInputError } from "../loops/underwrite.js";
import { Chain, storedDecision } from "../solana/chain.js";
import { KoRemaAccounts } from "../solana/accounts.js";
import { DemoActions, UserFacingError } from "./demoActions.js";
import { ScenarioKind, ScenarioLab, SCENARIOS } from "../scenarios/scenarioLab.js";
import { mountX402, X402_ROUTES } from "./x402.js";
import { pythPriceAccount } from "../adapters/oracle.js";

/** Logs the real error and sends the user one plain sentence (never a stack trace or raw code). */
function sendError(res: express.Response, err: unknown, plain: string, status = 503) {
  if (err instanceof UserFacingError || err instanceof UserInputError) {
    res.status(400).json({ error: err.message });
    return;
  }
  console.error("[ko-rema/api]", plain, err);
  res.status(status).json({ error: plain });
}

function parseMarketKey(raw: unknown): MarketKey {
  return isMarketKey(raw) ? raw : "sol";
}

function parseAmounts(body: any): { collateralAmount: number; requestedUsdc: number } | string {
  const collateralAmount = Number(body?.collateralAmount ?? 0);
  const requestedUsdc = Number(body?.requestedUsdc ?? 0);
  if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) return "Enter how much collateral you want to deposit.";
  if (!Number.isFinite(requestedUsdc) || requestedUsdc <= 0) return "Enter how much USDC you want to borrow.";
  return { collateralAmount, requestedUsdc };
}

export function createApiServer(deps: {
  config: AgentConfig;
  chain: Chain;
  accounts: KoRemaAccounts;
  marketData: MarketDataService;
  strategyAgent: StrategyAgent;
  underwriteLoop: UnderwritingLoop;
  defenseLoop?: { lastCycleAt: number };
  scenarioLab?: ScenarioLab;
  getPolicy?: () => unknown;
  assess?: (market: MarketKey, collateral?: number) => Promise<unknown>;
}) {
  const app = express();
  app.use(cors());
  app.use(express.json());
  const demo = new DemoActions(deps.config, deps.chain, deps.accounts, deps.underwriteLoop);
  const cluster = deps.config.cluster;

  app.get("/health", (_req, res) => {
    res.json({
      service: "ko-rema-agent",
      commit: (process.env.RENDER_GIT_COMMIT || "local").slice(0, 7),
      cluster,
      programId: deps.config.programId,
      agent: deps.chain.agentPublicKey()?.toBase58() ?? null,
      readiness: {
        programReadable: deps.accounts.isReadable(),
        agentCanSign: deps.accounts.isWritable(),
        demoKeyConfigured: deps.chain.demo !== null,
        aiStrategyConfigured: deps.strategyAgent.isConfigured(),
      },
      loops: {
        underwrite: { onRequest: true, lastDecisionAt: deps.underwriteLoop.lastCheckAt || null },
        defense: { everySec: Math.round(deps.config.defensePollMs / 1000), lastCheckAt: deps.defenseLoop?.lastCycleAt || null },
      },
      timestamp: new Date().toISOString(),
    });
  });

  // Which upstream data sources this server can reach right now (no secrets, short timeouts).
  app.get("/health/sources", async (_req, res) => {
    const probe = async (name: string, fn: () => Promise<unknown>) => {
      const t = Date.now();
      try {
        await fn();
        return { name, ok: true, ms: Date.now() - t };
      } catch (err) {
        return { name, ok: false, ms: Date.now() - t, reason: err instanceof Error ? err.message.slice(0, 120) : "failed" };
      }
    };
    const get = async (url: string) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    };
    const rpc = async (url: string) => {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth", params: [] }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as { result?: string };
      if (!j.result) throw new Error("no result");
    };
    const results = await Promise.all([
      probe("pyth_sol_account", async () => {
        const r = await fetch(deps.config.mainnetRpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [pythPriceAccount(PYTH_FEED_IDS.sol), { encoding: "base64" }] }),
        });
        const j = (await r.json()) as { result?: { value?: unknown } };
        if (!j.result?.value) throw new Error("account missing");
      }),
      probe("jupiter_quote", () => get(`${deps.config.jupiterQuoteApi}?inputMint=${SOLANA_MAINNET_MINTS.sol}&outputMint=${SOLANA_MAINNET_MINTS.usdc}&amount=100000000`)),
      probe("coinbase", () => get("https://api.coinbase.com/v2/prices/SOL-USD/spot")),
      probe("kucoin", () => get("https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=SOL-USDT")),
      probe("gate_orca", () => get("https://api.gateio.ws/api/v4/spot/tickers?currency_pair=ORCA_USDT")),
      probe("mexc_jup", () => get("https://api.mexc.com/api/v3/ticker/price?symbol=JUPUSDT")),
      probe("defillama_fallback", () => get("https://coins.llama.fi/prices/current/coingecko:solana")),
      probe("rpc_mainnet_read_only", () => rpc(deps.config.mainnetRpcUrl)),
      probe(`rpc_${cluster}`, () => rpc(deps.config.rpcUrl)),
    ]);
    res.json({ sources: results, timestamp: new Date().toISOString() });
  });

  /** The agent's identity: a public key, the program it signs for, its endpoints and track record. */
  app.get("/agent", async (_req, res) => {
    try {
      const identity = await deps.accounts.readAgentIdentity(deps.strategyAgent.isConfigured() ? deps.config.llmProvider : "rules-only");
      res.json({
        name: "Ko-Rema",
        description: "AI lending agent: values collateral at min(oracle, real sell quote for the exact size) and refuses prices that are not real.",
        ...identity,
        explorer: identity.agent ? solscanUrl("account", identity.agent, cluster) : null,
        decisionLog: "Every action the agent signs carries an SPL Memo with its decision, right before the action, in the same transaction.",
        endpoints: {
          quote: `${deps.config.publicUrl}/api/quote`,
          borrow: `${deps.config.publicUrl}/api/borrow`,
          markets: `${deps.config.publicUrl}/api/markets`,
          logs: `${deps.config.publicUrl}/api/logs`,
          policy: `${deps.config.publicUrl}/api/policy`,
          credit: `${deps.config.publicUrl}/api/credit/<wallet>`,
          x402: `${deps.config.publicUrl}/x402`,
        },
        paid: Object.values(X402_ROUTES).map((r) => ({ path: r.path, priceUsdc: r.priceUsdc })),
      });
    } catch (err) {
      sendError(res, err, "The agent's identity couldn't be read right now. Please try again shortly.");
    }
  });

  app.get("/api/markets", async (_req, res) => {
    try {
      const results = await Promise.all(
        MARKET_KEYS.map(async (key) => {
          const state = await deps.marketData.loadMarketState(key);
          const onChain = deps.accounts.isReadable() ? await deps.accounts.readMarket(key).catch(() => null) : null;
          return { ...state.snapshot, oracleSource: state.oracleSource, onChain };
        })
      );
      res.json({ markets: results });
    } catch (err) {
      sendError(res, err, "Live market data is taking longer than usual. Please try again in a few seconds.");
    }
  });

  app.post("/api/quote", async (req, res) => {
    try {
      const a = parseAmounts(req.body);
      if (typeof a === "string") {
        res.status(400).json({ error: a });
        return;
      }
      const borrower = typeof req.body?.borrower === "string" ? req.body.borrower : undefined;
      const decision = await deps.underwriteLoop.quoteRequest(parseMarketKey(req.body?.marketKey), a.collateralAmount, a.requestedUsdc, borrower);
      res.json({ decision });
    } catch (err) {
      sendError(res, err, "The agent couldn't price this loan right now. Please try again in a few seconds.");
    }
  });

  /**
   * Ask the agent for a loan. Approved: a deposit_and_borrow transaction the agent has co-signed
   * (decision memo first) for the borrower to sign and send. Refused: the memo transaction.
   */
  app.post("/api/borrow", async (req, res) => {
    try {
      const a = parseAmounts(req.body);
      if (typeof a === "string") {
        res.status(400).json({ error: a });
        return;
      }
      const borrower = String(req.body?.borrower ?? "");
      const result = await deps.underwriteLoop.processLoanRequest({ marketKey: parseMarketKey(req.body?.marketKey), ...a, borrower });
      res.json(result);
    } catch (err) {
      sendError(res, err, "The agent couldn't decide this loan right now. Please try again in a few seconds.");
    }
  });

  app.get("/api/positions", async (req, res) => {
    try {
      const borrower = req.query.borrower ? String(req.query.borrower) : undefined;
      const loans = await deps.accounts.fetchAllLoans(borrower);
      const stateCache = new Map<MarketKey, Awaited<ReturnType<MarketDataService["loadMarketState"]>>>();
      const positions = [];
      for (const loan of loans) {
        let st = stateCache.get(loan.marketKey);
        if (!st) {
          st = await deps.marketData.loadMarketState(loan.marketKey);
          stateCache.set(loan.marketKey, st);
        }
        const exitQuote = computeExitQuote(st.quoteV2AtSize, st.v3Bids, loan.collateralAmount, st.v2RouteDescription);
        const oracleValue = loan.collateralAmount * st.oraclePriceUsd;
        const haircutBps =
          oracleValue > 0 && exitQuote.bestExitUsdc < oracleValue ? Math.round(((oracleValue - exitQuote.bestExitUsdc) / oracleValue) * 10_000) : 0;
        positions.push(deps.accounts.toEnrichedPosition(loan, oracleValue, exitQuote.bestExitUsdc, haircutBps, st.def.liquidationThresholdBps));
      }
      res.json({ positions });
    } catch (err) {
      sendError(res, err, "Positions couldn't be loaded right now. Please try again shortly.");
    }
  });

  /** The audit log, read back from chain: the memos on the agent's own transactions. */
  app.get("/api/logs", async (req, res) => {
    try {
      const market = req.query.market ? String(req.query.market).toUpperCase() : undefined;
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 60) || 60));
      const decisions = await deps.accounts.fetchDecisions(limit);
      const logs = decisions
        .filter((d) => !market || d.record?.market.toUpperCase() === market)
        .map((d) => ({
          signature: d.signature,
          slot: d.slot,
          blockTime: d.blockTime,
          failed: d.failed,
          sha256: d.sha256 ?? null,
          record: d.sha256 ? storedDecision(d.sha256) ?? d.record : d.record,
          compact: Boolean(d.sha256),
          explorer: solscanUrl("tx", d.signature, cluster),
        }));
      res.json({ agent: deps.chain.agentPublicKey()?.toBase58() ?? null, cluster, logs });
    } catch (err) {
      sendError(res, err, "The audit log couldn't be loaded right now. Please try again shortly.");
    }
  });

  /** The full decision behind a memo that had to be written in compact form (its sha256 is on chain). */
  app.get("/api/decisions/:sha256", (req, res) => {
    const record = storedDecision(String(req.params.sha256));
    if (!record) {
      res.status(404).json({ error: "This agent does not hold that decision." });
      return;
    }
    res.json({ sha256: req.params.sha256, record });
  });

  /** Everything the program keeps on chain for the app: config, agent record, markets, rulebook. */
  app.get("/api/accounts", async (_req, res) => {
    try {
      const [agentIdentity, markets, policy] = await Promise.all([
        deps.accounts.readAgentIdentity(deps.strategyAgent.isConfigured() ? deps.config.llmProvider : "rules-only"),
        Promise.all(MARKET_KEYS.map((k) => deps.accounts.readMarket(k).then((m) => ({ key: k, ...m })).catch(() => null))),
        deps.accounts.readPolicy().catch(() => null),
      ]);
      res.json({
        cluster,
        programId: deps.config.programId,
        config: deps.chain.pda.config().toBase58(),
        usdcMint: deps.config.usdcMint,
        agentIdentity,
        markets: markets.filter(Boolean),
        policy: policy ? { account: policy.account, authority: policy.authority, updatedAt: policy.updatedAt } : null,
      });
    } catch (err) {
      sendError(res, err, "The program's accounts couldn't be read right now. Please try again shortly.");
    }
  });

  app.get("/api/policy", async (_req, res) => {
    try {
      const onChain = await deps.accounts.readPolicy().catch(() => null);
      res.json({
        account: onChain?.account ?? deps.chain.pda.policy().toBase58(),
        authority: onChain?.authority ?? null,
        agent: deps.chain.agentPublicKey()?.toBase58() ?? null,
        policy: onChain ?? deps.getPolicy?.() ?? null,
      });
    } catch (err) {
      sendError(res, err, "The rulebook couldn't be read right now. Please try again shortly.");
    }
  });

  app.get("/api/credit/:wallet", async (req, res) => {
    try {
      res.json({ credit: await deps.accounts.readBorrowerCredit(String(req.params.wallet)) });
    } catch (err) {
      sendError(res, err, "That wallet's credit couldn't be read. Check the address and try again.", 400);
    }
  });

  app.get("/api/scenarios", (_req, res) => {
    res.json({
      scenarios: Object.entries(SCENARIOS).map(([kind, s]) => ({ kind, title: s.title, story: s.story, market: s.market })),
    });
  });

  app.post("/api/scenario", async (req, res) => {
    try {
      const kind = String(req.body?.kind ?? "") as ScenarioKind;
      if (!deps.scenarioLab || !(kind in SCENARIOS)) {
        res.status(400).json({ error: "Pick one of the scenarios listed on the page." });
        return;
      }
      res.json({ result: await deps.scenarioLab.run(kind) });
    } catch (err) {
      sendError(res, err, "The scenario couldn't run right now. Please try again in a few seconds.");
    }
  });

  app.post("/api/faucet", async (req, res) => {
    try {
      res.json(await demo.faucet(String(req.body?.address ?? ""), parseMarketKey(req.body?.marketKey)));
    } catch (err) {
      sendError(res, err, "Test tokens couldn't be sent right now. Please try again in a minute.");
    }
  });

  app.post("/api/replay-attack", async (_req, res) => {
    try {
      res.json(await demo.replayAttack());
    } catch (err) {
      sendError(res, err, "The attack replay couldn't start right now. Please try again in a minute.");
    }
  });

  app.get("/api/replay-attack/:id", (req, res) => {
    const track = demo.replayStatus(String(req.params.id));
    if (!track) {
      res.status(404).json({ error: "That replay is not known to this agent." });
      return;
    }
    res.json(track);
  });

  // x402 pay per answer (free price list at GET /x402). Paid routes fail closed on their own.
  if (deps.assess) {
    mountX402(app, {
      config: deps.config,
      assess: deps.assess,
      quote: (m, c, u, b) => deps.underwriteLoop.quoteRequest(m, c, u, b),
    });
  }

  return app;
}
