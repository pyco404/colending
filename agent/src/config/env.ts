import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import {
  KoRemaDeployment,
  MarketKey,
  MARKET_KEYS,
  SOLANA_MARKETS,
  SolanaCluster,
  defaultRpcUrl,
  pdas,
  KO_REMA_PROGRAM_ID,
} from "@ko-rema/shared";
import { PublicKey } from "@solana/web3.js";

dotenv.config({ path: path.resolve(process.cwd(), "../.env") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

export interface MarketDefinition {
  key: MarketKey;
  symbol: string;
  /** Mainnet mint: every price and sell quote is read for this mint. */
  mainnetMint: string;
  /** Collateral mint on the deployment cluster (a test mint on devnet). Empty until deployed. */
  mint: string;
  decimals: number;
  /** Market PDA. Empty until deployed. */
  account: string;
  hardCapUsdc: number;
  liquidationThresholdBps: number;
  /** Long-tail demo market (the Bonzo replay target). */
  longTail: boolean;
}

export interface AgentConfig {
  cluster: SolanaCluster;
  rpcUrl: string;
  /** Mainnet RPC, read only (Jito stake pool rate). Never sent a transaction. */
  mainnetRpcUrl: string;
  programId: string;
  /** Agent keypair (JSON array, base58 secret, or a path to a keypair file). */
  agentSecret: string;
  /** Devnet demo key: faucet and attack replay only. */
  demoSecret: string;
  /** The agent's public key, from the deployment (lets a read-only process find the audit log). */
  agentPubkey: string;
  usdcMint: string;
  jupiterQuoteApi: string;
  /** Public URL where clients reach this agent. */
  publicUrl: string;
  /** Claude goes first whenever a key is set; llmProvider is the second choice. */
  anthropicApiKey: string;
  anthropicModel: string;
  llmProvider: "glm" | "gemini" | "openai";
  glmApiKey: string;
  glmModel: string;
  glmBaseUrl: string;
  geminiApiKey: string;
  geminiModel: string;
  openaiApiKey: string;
  openaiModel: string;
  apiPort: number;
  defensePollMs: number;
  risk: {
    maxDivergenceBps: number;
    maxSlippageBps: number;
    baseLtvBps: number;
    minLtvBps: number;
    liquidationThresholdBps: number;
    minLoanUsdc: number;
    /** From the on-chain rulebook (Policy PDA). */
    minOpeningHealth?: number;
    attackCostSafetyFactor?: number;
  };
  markets: Record<MarketKey, MarketDefinition>;
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseCluster(raw: string | undefined): SolanaCluster {
  if (raw === "mainnet-beta" || raw === "localnet") return raw;
  return "devnet";
}

/** deployments/<cluster>.json written by scripts/setup-solana.ts, if present. */
export function loadDeployment(cluster: SolanaCluster): KoRemaDeployment | null {
  const candidates = [
    path.resolve(process.cwd(), `deployments/${cluster}.json`),
    path.resolve(process.cwd(), `../deployments/${cluster}.json`),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8")) as KoRemaDeployment;
  }
  return null;
}

export function loadConfig(): AgentConfig {
  const cluster = parseCluster(process.env.SOLANA_CLUSTER);
  if (cluster === "mainnet-beta") {
    throw new Error("Colending runs on devnet or localnet only. Mainnet is read for prices, never written.");
  }
  const dep = loadDeployment(cluster);
  const programId = process.env.KO_REMA_PROGRAM_ID || dep?.programId || KO_REMA_PROGRAM_ID.toBase58();
  const find = pdas(new PublicKey(programId));
  const hardCap = numEnv("PER_LOAN_CAP_USDC", 500);

  const markets = Object.fromEntries(
    MARKET_KEYS.map((key) => {
      const info = SOLANA_MARKETS[key];
      const envMint = process.env[`${key.toUpperCase()}_MINT`];
      const mint = envMint || dep?.markets?.[key]?.mint || "";
      const account = mint ? find.market(new PublicKey(mint)).toBase58() : "";
      const def: MarketDefinition = {
        key,
        symbol: info.symbol,
        mainnetMint: info.mainnetMint,
        mint,
        decimals: info.decimals,
        account,
        hardCapUsdc: hardCap,
        liquidationThresholdBps: info.liquidationThresholdBps,
        longTail: info.longTail,
      };
      return [key, def];
    })
  ) as Record<MarketKey, MarketDefinition>;

  return {
    cluster,
    rpcUrl: process.env.SOLANA_RPC_URL || defaultRpcUrl(cluster),
    mainnetRpcUrl: process.env.SOLANA_MAINNET_RPC_URL || defaultRpcUrl("mainnet-beta"),
    programId,
    agentSecret: process.env.SOLANA_AGENT_KEYPAIR || "",
    demoSecret: process.env.SOLANA_DEMO_KEYPAIR || "",
    agentPubkey: process.env.AGENT_PUBKEY || dep?.agent || "",
    usdcMint: process.env.USDC_MINT || dep?.usdcMint || "",
    jupiterQuoteApi: process.env.JUPITER_QUOTE_API || "https://lite-api.jup.ag/swap/v1/quote",
    publicUrl: (process.env.AGENT_PUBLIC_URL || "http://localhost:4000").replace(/\/$/, ""),
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
    anthropicModel: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
    llmProvider:
      process.env.LLM_PROVIDER === "openai"
        ? "openai"
        : process.env.LLM_PROVIDER === "gemini"
          ? "gemini"
          : "glm",
    glmApiKey: process.env.GLM_API_KEY || "",
    glmModel: process.env.GLM_MODEL || "glm-4.5-flash",
    glmBaseUrl: process.env.GLM_BASE_URL || "https://api.z.ai/api/paas/v4/chat/completions",
    geminiApiKey: process.env.GEMINI_API_KEY || "",
    geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
    apiPort: numEnv("PORT", numEnv("AGENT_API_PORT", 4000)),
    defensePollMs: numEnv("DEFENSE_POLL_MS", 60000),
    risk: {
      maxDivergenceBps: numEnv("MAX_DIVERGENCE_BPS", 1500),
      maxSlippageBps: numEnv("MAX_SLIPPAGE_BPS", 300),
      baseLtvBps: numEnv("BASE_LTV_BPS", 7000),
      minLtvBps: numEnv("MIN_LTV_BPS", 3500),
      liquidationThresholdBps: numEnv("LIQUIDATION_THRESHOLD_BPS", 8200),
      minLoanUsdc: numEnv("MIN_LOAN_USDC", 5),
    },
    markets,
  };
}
