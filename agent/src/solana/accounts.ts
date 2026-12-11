import { BN } from "@coral-xyz/anchor";
import { PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
import {
  AgentIdentity,
  CREDIT_TIER_NAMES,
  DecisionRecord,
  EnrichedPosition,
  LOAN_STATUS_NAMES,
  LoanStatus,
  MARKET_KEYS,
  MarketAccountRecord,
  MarketKey,
} from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import {
  ClosedOutcome,
  computeCreditTier,
  CREDIT_TIER_CODES,
  CreditTier,
  KoRemaPolicy,
  policyFromAccount,
  recentFromAccount,
} from "../adapters/policy.js";
import { Chain, PublishedDecision } from "./chain.js";

export interface OnChainLoan {
  loanId: number;
  /** Loan PDA. */
  account: string;
  borrower: string;
  marketKey: MarketKey;
  collateralMint: string;
  collateralSymbol: string;
  collateralAmount: number;
  requestedUsdc: number;
  principalUsdc: number;
  accruedInterestUsdc: number;
  totalDebtUsdc: number;
  exitValueAtOpenUsdc: number;
  haircutBpsAtOpen: number;
  healthBps: number;
  status: LoanStatus;
  openedAt: number;
}

export interface BorrowerCredit {
  /** BorrowerCredit PDA. */
  account: string;
  wallet: string;
  exists: boolean;
  tier: CreditTier;
  loansRepaid: number;
  loansLiquidated: number;
  recent: ClosedOutcome[];
  lastLoanId: number;
  updatedAt: string | null;
}

/** One decision read back from the chain (the memo of an agent-signed transaction). */
export interface ChainDecision {
  signature: string;
  slot: number;
  blockTime: number | null;
  memo: string;
  record: DecisionRecord | null;
  /** sha256 of the full JSON, when the memo carried the compact form. */
  sha256?: string;
  failed: boolean;
}

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;
const num = (v: BN | number | bigint | { toString(): string }) => Number(v.toString());

/** Splits an RPC `memo` field ("[len] text; [len] text") into the memo texts. */
export function parseRpcMemoField(field: string | null | undefined): string[] {
  if (!field) return [];
  const out: string[] = [];
  const re = /\[(\d+)\] /g;
  let m: RegExpExecArray | null;
  const starts: Array<{ at: number; len: number }> = [];
  while ((m = re.exec(field)) !== null) starts.push({ at: m.index + m[0].length, len: Number(m[1]) });
  for (const s of starts) out.push(field.slice(s.at, s.at + s.len));
  return out;
}

/**
 * Everything Colending keeps on chain, read and (for the agent) written through the program:
 * markets, loans, borrower credit, the rulebook, and the decision memos.
 */
export class KoRemaAccounts {
  private readonly bySymbolMint = new Map<string, MarketKey>();

  constructor(
    private readonly config: AgentConfig,
    readonly chain: Chain
  ) {
    for (const k of MARKET_KEYS) {
      const m = config.markets[k];
      if (m.mint) this.bySymbolMint.set(m.mint, k);
    }
  }

  isReadable(): boolean {
    return Boolean(this.config.usdcMint) && MARKET_KEYS.some((k) => this.config.markets[k].account);
  }

  isWritable(): boolean {
    return this.chain.isWritable() && this.isReadable();
  }

  // ---------------------------------------------------------------------------------------------
  // Rulebook
  // ---------------------------------------------------------------------------------------------

  async readPolicy(): Promise<KoRemaPolicy & { account: string; authority: string; updatedAt: string }> {
    const address = this.chain.pda.policy();
    const acc = await this.chain.program.account.policy.fetch(address);
    return {
      ...policyFromAccount(acc),
      account: address.toBase58(),
      authority: acc.authority.toBase58(),
      updatedAt: new Date(num(acc.updatedAt) * 1000).toISOString(),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Markets
  // ---------------------------------------------------------------------------------------------

  async readMarket(marketKey: MarketKey): Promise<MarketAccountRecord> {
    const def = this.config.markets[marketKey];
    if (!def.account) throw new Error(`The ${def.symbol} market is not deployed on ${this.config.cluster}.`);
    const m = await this.chain.program.account.market.fetch(new PublicKey(def.account));
    return {
      account: def.account,
      mint: m.mint.toBase58(),
      status: m.status === 1 ? "paused" : "active",
      exposureUsdc: num(m.exposureUsdc) / 1e6,
      exposureCapUsdc: num(m.exposureCapUsdc) / 1e6,
      maxLoanCapUsdc: num(m.maxLoanCapUsdc) / 1e6,
      liquidationThresholdBps: m.liquidationThresholdBps,
      loansOpened: num(m.loansOpened),
      statusChangedAt: num(m.statusChangedAt) > 0 ? new Date(num(m.statusChangedAt) * 1000).toISOString() : null,
    };
  }

  /** On-chain pause flag. Null when it cannot be read. */
  async fetchMarketPaused(marketKey: MarketKey): Promise<boolean | null> {
    try {
      return (await this.readMarket(marketKey)).status === "paused";
    } catch {
      return null;
    }
  }

  /** The devnet replay feed written to the market account (USD price and age in seconds), if any. */
  async readReplayFeed(marketKey: MarketKey): Promise<{ priceUsd: number; ageSeconds: number } | null> {
    const def = this.config.markets[marketKey];
    if (!def.account) return null;
    try {
      const m = await this.chain.program.account.market.fetch(new PublicKey(def.account));
      const price = num(m.replayPriceE8) / 1e8;
      const setAt = num(m.replaySetAt);
      if (!(price > 0) || setAt <= 0) return null;
      return { priceUsd: price, ageSeconds: Math.floor(Date.now() / 1000) - setAt };
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Loans
  // ---------------------------------------------------------------------------------------------

  async fetchAllLoans(borrower?: string): Promise<OnChainLoan[]> {
    if (!this.isReadable()) {
      throw new Error("The Colending program is not set up on this cluster. Run scripts/setup-solana.ts first.");
    }
    const filters = borrower ? [{ memcmp: { offset: 8 + 8, bytes: new PublicKey(borrower).toBase58() } }] : [];
    const raw = await this.chain.program.account.loan.all(filters);
    const now = Math.floor(Date.now() / 1000);
    const marketByAccount = new Map<string, MarketKey>();
    for (const k of MARKET_KEYS) if (this.config.markets[k].account) marketByAccount.set(this.config.markets[k].account, k);
    const interestBps: Record<string, number> = {};

    const loans: OnChainLoan[] = [];
    for (const { publicKey, account: l } of raw) {
      const status = (LOAN_STATUS_NAMES[l.status] ?? "NONE") as LoanStatus;
      if (status === "NONE") continue;
      const marketKey = marketByAccount.get(l.market.toBase58());
      if (!marketKey) continue;
      const def = this.config.markets[marketKey];
      if (interestBps[marketKey] === undefined) {
        const m = await this.chain.program.account.market.fetch(l.market);
        interestBps[marketKey] = m.annualInterestBps;
      }
      const principal = num(l.principalUsdc) / 1e6;
      const elapsed = status === "ACTIVE" ? Math.max(0, now - num(l.accruesFrom)) : 0;
      const interest = (principal * interestBps[marketKey] * elapsed) / (10_000 * SECONDS_PER_YEAR);
      loans.push({
        loanId: num(l.loanId),
        account: publicKey.toBase58(),
        borrower: l.borrower.toBase58(),
        marketKey,
        collateralMint: def.mint,
        collateralSymbol: def.symbol,
        collateralAmount: num(l.collateralAmount) / 10 ** def.decimals,
        requestedUsdc: num(l.requestedUsdc) / 1e6,
        principalUsdc: principal,
        accruedInterestUsdc: Math.round(interest * 1e6) / 1e6,
        totalDebtUsdc: Math.round((principal + interest) * 1e6) / 1e6,
        exitValueAtOpenUsdc: num(l.exitValueAtOpenUsdc) / 1e6,
        haircutBpsAtOpen: l.haircutBps,
        healthBps: l.healthBps,
        status,
        openedAt: num(l.openedAt),
      });
    }
    return loans.sort((a, b) => b.loanId - a.loanId);
  }

  async fetchActiveLoans(): Promise<OnChainLoan[]> {
    return (await this.fetchAllLoans()).filter((l) => l.status === "ACTIVE");
  }

  /** Debt open in a market right now (principal + interest). */
  async fetchActiveDebtUsdc(marketKey: MarketKey): Promise<number> {
    if (!this.isReadable()) return 0;
    const active = await this.fetchActiveLoans();
    return active.filter((l) => l.marketKey === marketKey).reduce((s, l) => s + l.totalDebtUsdc, 0);
  }

  toEnrichedPosition(
    loan: OnChainLoan,
    oracleValueUsdc: number,
    exitValueUsdc: number,
    haircutBps: number,
    liquidationThresholdBps: number
  ): EnrichedPosition {
    const health = (value: number) =>
      loan.totalDebtUsdc > 0 ? Math.round(((value * (liquidationThresholdBps / 10_000)) / loan.totalDebtUsdc) * 1000) / 1000 : 999;
    return {
      loanId: loan.loanId,
      borrower: loan.borrower,
      marketKey: loan.marketKey,
      collateralSymbol: loan.collateralSymbol,
      collateralMint: loan.collateralMint,
      collateralAmount: loan.collateralAmount,
      principalUsdc: loan.principalUsdc,
      accruedInterestUsdc: loan.accruedInterestUsdc,
      totalDebtUsdc: loan.totalDebtUsdc,
      oracleValueUsdc: Math.round(oracleValueUsdc * 100) / 100,
      exitValueUsdc: Math.round(exitValueUsdc * 100) / 100,
      haircutBps,
      exitHealthFactor: health(exitValueUsdc),
      oracleHealthFactor: health(oracleValueUsdc),
      status: loan.status,
      account: loan.account,
      healthBpsOnChain: loan.healthBps,
      openedAt: loan.openedAt,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Borrower credit
  // ---------------------------------------------------------------------------------------------

  async readBorrowerCredit(wallet: string): Promise<BorrowerCredit> {
    const address = this.chain.pda.credit(new PublicKey(wallet));
    const acc = await this.chain.program.account.borrowerCredit.fetchNullable(address);
    if (!acc) {
      return {
        account: address.toBase58(),
        wallet,
        exists: false,
        tier: "new",
        loansRepaid: 0,
        loansLiquidated: 0,
        recent: [],
        lastLoanId: 0,
        updatedAt: null,
      };
    }
    return {
      account: address.toBase58(),
      wallet,
      exists: true,
      tier: (CREDIT_TIER_NAMES[acc.tier] ?? "new") as CreditTier,
      loansRepaid: acc.loansRepaid,
      loansLiquidated: acc.loansLiquidated,
      recent: recentFromAccount(Array.from(acc.recent)),
      lastLoanId: num(acc.lastLoanId),
      updatedAt: new Date(num(acc.updatedAt) * 1000).toISOString(),
    };
  }

  /**
   * After a loan closes, the program has already written the repaid / liquidated counts. The agent
   * reads them, computes the tier, and writes it when it changed (decision memo first).
   */
  async refreshCreditTier(wallet: string, loanId: number): Promise<PublishedDecision | null> {
    const credit = await this.readBorrowerCredit(wallet);
    if (!credit.exists) return null;
    const tier = computeCreditTier(credit.loansRepaid, credit.loansLiquidated, credit.recent);
    if (tier === credit.tier) return null;
    const ix = await this.chain.program.methods
      .updateCreditTier(CREDIT_TIER_CODES[tier])
      .accountsPartial({
        agent: this.chain.requireAgent().publicKey,
        config: this.chain.pda.config(),
        credit: new PublicKey(credit.account),
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();
    return this.chain.sendDecision(
      {
        protocol: "ko-rema",
        version: "1.0",
        eventType: "CREDIT_UPDATED",
        market: "ALL",
        account: credit.account,
        timestamp: new Date().toISOString(),
        loanId,
        borrower: wallet,
        payload: { from: credit.tier, to: tier, loansRepaid: credit.loansRepaid, loansLiquidated: credit.loansLiquidated },
        rationale: `Credit for ${wallet.slice(0, 4)}...${wallet.slice(-4)} moved from ${credit.tier} to ${tier} after loan #${loanId} closed (${credit.loansRepaid} repaid, ${credit.loansLiquidated} liquidated).`,
      },
      [ix]
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Decision log (SPL Memos on agent-signed transactions)
  // ---------------------------------------------------------------------------------------------

  /** Newest first. Every agent action is signed by the agent key, so its signature list is the log. */
  async fetchDecisions(limit = 50, before?: string): Promise<ChainDecision[]> {
    const agent = this.chain.agentPublicKey();
    if (!agent) return [];
    const sigs = await this.chain.connection.getSignaturesForAddress(agent, { limit, before }, "confirmed");
    const out: ChainDecision[] = [];
    for (const s of sigs) {
      for (const memo of parseRpcMemoField(s.memo)) {
        let record: DecisionRecord | null = null;
        try {
          const parsed = JSON.parse(memo) as DecisionRecord & { sha256?: string };
          if (parsed?.protocol === "ko-rema") record = parsed;
        } catch {
          record = null;
        }
        if (!record) continue;
        out.push({
          signature: s.signature,
          slot: s.slot,
          blockTime: s.blockTime ?? null,
          memo,
          record,
          sha256: (record as { sha256?: string }).sha256,
          failed: s.err !== null,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------------
  // Agent identity
  // ---------------------------------------------------------------------------------------------

  async readAgentIdentity(strategyModel: string): Promise<AgentIdentity> {
    const agent = this.chain.agentPublicKey();
    let loansUnderwritten = 0;
    let attacksBlocked = 0;
    let badDebt = 0;
    try {
      const cfg = await this.chain.program.account.config.fetch(this.chain.pda.config());
      loansUnderwritten = num(cfg.nextLoanId) - 1;
    } catch {
      /* not deployed */
    }
    try {
      const decisions = await this.fetchDecisions(500);
      attacksBlocked = decisions.filter((d) => !d.failed && d.record?.eventType === "CIRCUIT_BREAKER_TRIPPED").length;
    } catch {
      /* RPC busy */
    }
    for (const k of MARKET_KEYS) {
      const acct = this.config.markets[k].account;
      if (!acct) continue;
      try {
        const m = await this.chain.program.account.market.fetch(new PublicKey(acct));
        badDebt += num(m.badDebtUsdc) / 1e6;
      } catch {
        /* not deployed */
      }
    }
    return {
      agent: agent?.toBase58() ?? "",
      programId: this.config.programId,
      cluster: this.config.cluster,
      endpoint: `${this.config.publicUrl}/agent`,
      loansUnderwritten: String(loansUnderwritten),
      attacksBlocked: String(attacksBlocked),
      badDebtUsdc: badDebt.toFixed(2),
      strategyModel,
      updatedAt: new Date().toISOString(),
    };
  }
}
