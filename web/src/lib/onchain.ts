/**
 * Reads Colending's program accounts straight from Solana in the browser: the rulebook (Policy PDA),
 * each market (Market PDA), a borrower's credit (BorrowerCredit PDA) and the program config.
 * Nothing here goes through the agent's server.
 */
import { BN, Program } from "@coral-xyz/anchor";
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  CREDIT_TIER_NAMES,
  KO_REMA_IDL,
  KO_REMA_PROGRAM_ID,
  KoRema,
  pdas,
  SolanaCluster,
  defaultRpcUrl,
  solscanUrl,
} from "@ko-rema/shared";

export const CLUSTER = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet") as SolanaCluster;
export const RPC_URL = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || defaultRpcUrl(CLUSTER);
export const PROGRAM_ID = new PublicKey(process.env.NEXT_PUBLIC_KO_REMA_PROGRAM_ID || KO_REMA_PROGRAM_ID);
export const CLUSTER_LABEL = CLUSTER === "localnet" ? "Solana localnet" : `Solana ${CLUSTER}`;

export const PDA = pdas(PROGRAM_ID);

let connection: Connection | null = null;
export function getConnection(): Connection {
  if (!connection) connection = new Connection(RPC_URL, "confirmed");
  return connection;
}

let program: Program<KoRema> | null = null;
/** Read-only Anchor client (no wallet): account decoding and instruction building. */
export function getProgram(): Program<KoRema> {
  if (!program) {
    const idl = { ...KO_REMA_IDL, address: PROGRAM_ID.toBase58() } as KoRema;
    program = new Program<KoRema>(idl, { connection: getConnection() } as never);
  }
  return program;
}

export function explorer(kind: "tx" | "account" | "token", id: string): string {
  return solscanUrl(kind, id, CLUSTER);
}

export function shortKey(key: string | null | undefined, n = 4): string {
  if (!key) return "";
  return key.length <= n * 2 + 1 ? key : `${key.slice(0, n)}…${key.slice(-n)}`;
}

export function isPublicKey(value: string): boolean {
  try {
    new PublicKey(value.trim());
    return value.trim().length >= 32;
  } catch {
    return false;
  }
}

const num = (v: BN | number) => (typeof v === "number" ? v : Number(v.toString()));
const unixToIso = (v: BN | number) => (num(v) > 0 ? new Date(num(v) * 1000).toISOString() : "");

export function formatUpdatedAt(v: string | undefined | null): string {
  if (!v) return "never";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  const mins = Math.round((Date.now() - d.getTime()) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return d.toLocaleDateString();
}

// ---------------------------------------------------------------------------------------------
// Market PDA
// ---------------------------------------------------------------------------------------------

export interface MarketAccountView {
  account: string;
  mint: string;
  status: "active" | "paused";
  exposureUsdc: number;
  exposureCapUsdc: number;
  maxLoanCapUsdc: number;
  liquidationThresholdBps: number;
  loansOpened: number;
  badDebtUsdc: number;
  updatedAt: string;
}

const marketCache = new Map<string, { at: number; value: MarketAccountView }>();

export async function readMarketAccount(address: string): Promise<MarketAccountView> {
  const hit = marketCache.get(address);
  if (hit && Date.now() - hit.at < 5_000) return hit.value;
  const m = await getProgram().account.market.fetch(new PublicKey(address));
  const value: MarketAccountView = {
    account: address,
    mint: m.mint.toBase58(),
    status: m.status === 1 ? "paused" : "active",
    exposureUsdc: num(m.exposureUsdc) / 1e6,
    exposureCapUsdc: num(m.exposureCapUsdc) / 1e6,
    maxLoanCapUsdc: num(m.maxLoanCapUsdc) / 1e6,
    liquidationThresholdBps: m.liquidationThresholdBps,
    loansOpened: num(m.loansOpened),
    badDebtUsdc: num(m.badDebtUsdc) / 1e6,
    updatedAt: unixToIso(m.statusChangedAt),
  };
  marketCache.set(address, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------------------------------------
// Policy PDA (the rulebook)
// ---------------------------------------------------------------------------------------------

export interface PolicyView {
  account: string;
  authority: string;
  updatedAt: string;
  text: string;
  values: Record<string, number>;
}

export const POLICY_ROWS: Array<{ key: string; label: string; format: (v: number | undefined) => string }> = [
  { key: "maxDivergenceBps", label: "Pause when oracle and real exit split by more than", format: (v) => bpsToPct(v) },
  { key: "maxSlippageBps", label: "Most slippage accepted when selling collateral", format: (v) => bpsToPct(v) },
  { key: "baseLtvBps", label: "Starting loan to value", format: (v) => bpsToPct(v) },
  { key: "minLtvBps", label: "Lowest loan to value before lending stops", format: (v) => bpsToPct(v) },
  { key: "minOpeningHealthBps", label: "Health a new loan must start with", format: (v) => (v == null ? "" : String(v / 10_000)) },
  { key: "maxHoldMinutes", label: "Longest wait before liquidating into a suspected manipulated dump", format: (v) => (v ? `${v} min` : "") },
  { key: "holdMinCexHealthBps", label: "Health needed at the exchange price to keep waiting", format: (v) => (v == null ? "" : String(v / 10_000)) },
  { key: "attackCostSafetyBps", label: "Total lending in a market stays under this share of what it costs to fake its price", format: (v) => (v == null ? "" : `${Math.round(v / 100)}%`) },
  { key: "perLoanCapUsdc", label: "Largest single loan", format: (v) => (v == null ? "" : `${v.toLocaleString()} USDC`) },
];

function bpsToPct(v: number | undefined): string {
  if (v == null || !Number.isFinite(v)) return "";
  return `${(v / 100).toFixed(v % 100 === 0 ? 0 : 2)}%`;
}

export async function readPolicyAccount(): Promise<PolicyView> {
  const address = PDA.policy();
  const p = await getProgram().account.policy.fetch(address);
  return {
    account: address.toBase58(),
    authority: p.authority.toBase58(),
    updatedAt: unixToIso(p.updatedAt),
    text: p.text,
    values: {
      maxDivergenceBps: p.maxDivergenceBps,
      maxSlippageBps: p.maxSlippageBps,
      baseLtvBps: p.baseLtvBps,
      minLtvBps: p.minLtvBps,
      minOpeningHealthBps: p.minOpeningHealthBps,
      maxHoldMinutes: p.maxHoldMinutes,
      holdMinCexHealthBps: p.holdMinCexHealthBps,
      attackCostSafetyBps: p.attackCostSafetyBps,
      perLoanCapUsdc: num(p.perLoanCapUsdc) / 1e6,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Config PDA (the program's admin, agent and pool)
// ---------------------------------------------------------------------------------------------

export interface ConfigView {
  account: string;
  admin: string;
  agent: string;
  usdcMint: string;
  totalLentUsdc: number;
  availableLiquidityUsdc: number;
  loansOpened: number;
}

export async function readConfigAccount(): Promise<ConfigView> {
  const address = PDA.config();
  const c = await getProgram().account.config.fetch(address);
  return {
    account: address.toBase58(),
    admin: c.admin.toBase58(),
    agent: c.agent.toBase58(),
    usdcMint: c.usdcMint.toBase58(),
    totalLentUsdc: num(c.totalLentUsdc) / 1e6,
    availableLiquidityUsdc: num(c.availableLiquidity) / 1e6,
    loansOpened: Math.max(0, num(c.nextLoanId) - 1),
  };
}

// ---------------------------------------------------------------------------------------------
// BorrowerCredit PDA (one per wallet, written only by the agent, cannot be moved)
// ---------------------------------------------------------------------------------------------

export interface BorrowerCreditView {
  account: string;
  wallet: string;
  exists: boolean;
  tier: string;
  loansRepaid: number;
  loansLiquidated: number;
  /** Newest first: R repaid, L liquidated. */
  recent: string;
  lastLoanId: number;
  updatedAt: string;
}

export async function readBorrowerCredit(wallet: string): Promise<BorrowerCreditView> {
  const owner = new PublicKey(wallet);
  const address = PDA.credit(owner);
  const c = await getProgram().account.borrowerCredit.fetchNullable(address);
  if (!c) {
    return { account: address.toBase58(), wallet: owner.toBase58(), exists: false, tier: "new", loansRepaid: 0, loansLiquidated: 0, recent: "", lastLoanId: 0, updatedAt: "" };
  }
  return {
    account: address.toBase58(),
    wallet: c.wallet.toBase58(),
    exists: true,
    tier: CREDIT_TIER_NAMES[c.tier] ?? "new",
    loansRepaid: c.loansRepaid,
    loansLiquidated: c.loansLiquidated,
    recent: Array.from(c.recent as number[])
      .map((o) => (o === 1 ? "R" : o === 2 ? "L" : ""))
      .join(""),
    lastLoanId: num(c.lastLoanId),
    updatedAt: unixToIso(c.updatedAt),
  };
}

// ---------------------------------------------------------------------------------------------
// Wallet-side helpers
// ---------------------------------------------------------------------------------------------

/** Token balance of a wallet (0 when it has no account for the mint yet). */
export async function tokenBalance(owner: string, mint: string, decimals: number): Promise<number> {
  const ata = getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner));
  try {
    const bal = await getConnection().getTokenAccountBalance(ata, "confirmed");
    return Number(bal.value.amount) / 10 ** decimals;
  } catch {
    return 0;
  }
}

/** The borrower's own repay instruction: pays principal + interest, gets the collateral back. */
export async function buildRepayIx(borrower: string, marketAccount: string, collateralMint: string): Promise<TransactionInstruction> {
  const owner = new PublicKey(borrower);
  const market = new PublicKey(marketAccount);
  const colMint = new PublicKey(collateralMint);
  const { usdcMint } = await readConfigAccount();
  const usdc = new PublicKey(usdcMint);
  return getProgram()
    .methods.repay()
    .accountsPartial({
      borrower: owner,
      config: PDA.config(),
      market,
      loan: PDA.loan(market, owner),
      credit: PDA.credit(owner),
      collateralMint: colMint,
      usdcMint: usdc,
      collateralVault: PDA.collateralVault(market),
      usdcVault: PDA.usdcVault(),
      borrowerCollateral: getAssociatedTokenAddressSync(colMint, owner),
      borrowerUsdc: getAssociatedTokenAddressSync(usdc, owner),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}
