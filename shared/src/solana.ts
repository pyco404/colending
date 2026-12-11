import { PublicKey } from "@solana/web3.js";
import { MarketKey, SolanaCluster } from "./types.js";
import { KO_REMA_IDL } from "./idl.js";

export const KO_REMA_PROGRAM_ID = new PublicKey(KO_REMA_IDL.address);

/** SPL Memo v2: every agent action is preceded by a memo with its decision. */
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** Mainnet mints. Prices and sell quotes always come from mainnet, even when loans run on devnet. */
export const SOLANA_MAINNET_MINTS = {
  usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  sol: "So11111111111111111111111111111111111111112",
  jitosol: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
  jup: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  orca: "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE",
} as const;

/** Circle's devnet USDC, used for x402 payments (the facilitator settles in it). */
export const USDC_DEVNET_CIRCLE = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/** Jito's SPL stake pool on mainnet: jitoSOL redeems for SOL at total_lamports / pool_token_supply. */
export const JITO_STAKE_POOL = "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb";

/** Pyth push oracle program: sponsored price feed accounts live at PDA(shard u16 LE, feed id). */
export const PYTH_PUSH_ORACLE = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";

/** Pyth price feed ids. */
export const PYTH_FEED_IDS: Record<MarketKey, string> = {
  sol: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
  jitosol: "67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb",
  jup: "0a0408d619e9380abad35060f9192039ed5042fa6f82301d0e48bb52be830996",
  orca: "37505261e557e251290b8c8899453064e8d760ed5c65a779726f2490980da74c",
};

export interface SolanaMarketInfo {
  key: MarketKey;
  symbol: string;
  name: string;
  mainnetMint: string;
  decimals: number;
  liquidationThresholdBps: number;
  annualInterestBps: number;
  /** The long-tail demo market the Bonzo replay targets. */
  longTail: boolean;
}

export const SOLANA_MARKETS: Record<MarketKey, SolanaMarketInfo> = {
  sol: { key: "sol", symbol: "SOL", name: "Solana", mainnetMint: SOLANA_MAINNET_MINTS.sol, decimals: 9, liquidationThresholdBps: 8500, annualInterestBps: 600, longTail: false },
  jitosol: { key: "jitosol", symbol: "jitoSOL", name: "Jito staked SOL", mainnetMint: SOLANA_MAINNET_MINTS.jitosol, decimals: 9, liquidationThresholdBps: 8200, annualInterestBps: 600, longTail: false },
  jup: { key: "jup", symbol: "JUP", name: "Jupiter", mainnetMint: SOLANA_MAINNET_MINTS.jup, decimals: 6, liquidationThresholdBps: 7800, annualInterestBps: 800, longTail: false },
  orca: { key: "orca", symbol: "ORCA", name: "Orca", mainnetMint: SOLANA_MAINNET_MINTS.orca, decimals: 6, liquidationThresholdBps: 7500, annualInterestBps: 900, longTail: true },
};

export const MARKET_KEYS: MarketKey[] = ["sol", "jitosol", "jup", "orca"];

export function isMarketKey(raw: unknown): raw is MarketKey {
  return typeof raw === "string" && (MARKET_KEYS as string[]).includes(raw);
}

/** What the setup script writes to deployments/<cluster>.json. */
export interface KoRemaDeployment {
  cluster: SolanaCluster;
  programId: string;
  admin: string;
  agent: string;
  demoAuthority: string;
  usdcMint: string;
  config: string;
  policy: string;
  usdcVault: string;
  markets: Record<MarketKey, { mint: string; market: string; collateralVault: string }>;
  createdAt: string;
}

const seed = (s: string) => new TextEncoder().encode(s);

export function pdas(programId: PublicKey = KO_REMA_PROGRAM_ID) {
  const find = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
  return {
    config: () => find(seed("config")),
    policy: () => find(seed("policy")),
    usdcVault: () => find(seed("usdc_vault")),
    market: (collateralMint: PublicKey) => find(seed("market"), collateralMint.toBytes()),
    collateralVault: (market: PublicKey) => find(seed("collateral_vault"), market.toBytes()),
    loan: (market: PublicKey, borrower: PublicKey) => find(seed("loan"), market.toBytes(), borrower.toBytes()),
    credit: (wallet: PublicKey) => find(seed("borrower"), wallet.toBytes()),
  };
}

export const LOAN_STATUS_NAMES = ["NONE", "ACTIVE", "REPAID", "LIQUIDATED"] as const;
export const CREDIT_TIER_NAMES = ["new", "good", "strong", "impaired"] as const;

/** Solscan links, cluster-aware. */
export function solscanUrl(kind: "tx" | "account" | "token", id: string, cluster: SolanaCluster | string = "devnet"): string {
  const suffix =
    cluster === "mainnet-beta" || cluster === "mainnet"
      ? ""
      : cluster === "localnet"
        ? `?cluster=custom&customUrl=${encodeURIComponent("http://localhost:8899")}`
        : `?cluster=${cluster}`;
  return `https://solscan.io/${kind}/${id}${suffix}`;
}

export function defaultRpcUrl(cluster: SolanaCluster): string {
  if (cluster === "mainnet-beta") return "https://api.mainnet-beta.solana.com";
  if (cluster === "localnet") return "http://127.0.0.1:8899";
  return "https://api.devnet.solana.com";
}
