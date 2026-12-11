import { BN } from "@coral-xyz/anchor";
import { LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import { randomUUID } from "crypto";
import { MarketKey, ValuationDecision } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { Chain } from "../solana/chain.js";
import { KoRemaAccounts } from "../solana/accounts.js";
import { BorrowOutcome, toPublicKey, UnderwritingLoop } from "../loops/underwrite.js";

/** Test collateral a visitor receives per faucet call (devnet test mints with no value). */
const FAUCET_AMOUNTS: Record<MarketKey, number> = {
  sol: 20,
  jitosol: 20,
  jup: 10_000,
  orca: 2_000,
};
/** Devnet SOL for fees and the rent of the loan, credit and USDC accounts (about 0.007 SOL). */
const FAUCET_GAS_SOL = 0.03;
/** Test USDC sent with collateral so a borrower can pay the interest when repaying (only when the demo key mints USDC). */
const FAUCET_INTEREST_USDC = 5;
const FAUCET_COOLDOWN_MS = 10 * 60_000;
const REPLAY_COOLDOWN_MS = 5 * 60_000;

/** The Bonzo shape: about $3 of the long-tail token, a fake feed price, a $500 ask. */
const REPLAY_COLLATERAL = 3;
const REPLAY_ASK_USDC = 500;
const REPLAY_FAKE_PRICE_USD = 1_000_000;

export class UserFacingError extends Error {}

/** While a replay is being set up, the defense loop leaves the long-tail market alone so the underwriting path meets the attack loan. */
let replaySetupUntil = 0;
export function replaySetupInProgress(): boolean {
  return Date.now() < replaySetupUntil;
}

export interface ReplayTrack {
  id: string;
  stage: "waiting" | "refused" | "failed";
  spikeSignature: string;
  market: string;
  collateral: number;
  requestedUsdc: number;
  outcome?: BorrowOutcome;
  decision?: ValuationDecision;
  /** The agent's decision memo transaction (memo + pause_market). */
  decisionSignature?: string;
  message?: string;
  startedAt: string;
}

/**
 * Two devnet-only actions a visitor can trigger from the app:
 * - faucet: mint test collateral (and a little devnet SOL for fees) to their wallet so they can borrow.
 * - replay: re-run the July 11, 2026 Bonzo attack shape live (write an absurd price to the devnet
 *   replay feed, then ask for $500 against about $3 of ORCA). The agent decides it through its normal
 *   underwriting path, with no special case for the replay.
 * Both use the demo key, which the program lets write the replay feed and nothing else.
 */
export class DemoActions {
  private readonly faucetLast = new Map<string, number>();
  private replayLast = 0;
  private readonly replays = new Map<string, ReplayTrack>();

  constructor(
    private readonly config: AgentConfig,
    private readonly chain: Chain,
    private readonly accounts: KoRemaAccounts,
    private readonly underwrite: UnderwritingLoop
  ) {}

  private demo() {
    if (this.config.cluster !== "devnet" && this.config.cluster !== "localnet") {
      throw new UserFacingError("This action only exists on devnet.");
    }
    if (!this.chain.demo) throw new UserFacingError("Test tokens are not set up on this deployment.");
    return this.chain.demo;
  }

  async faucet(address: string, marketKey: MarketKey) {
    const owner = toPublicKey(address);
    if (!owner) throw new UserFacingError("That wallet address doesn't look right.");
    const last = this.faucetLast.get(owner.toBase58()) ?? 0;
    if (Date.now() - last < FAUCET_COOLDOWN_MS) {
      throw new UserFacingError("This wallet already got test tokens a few minutes ago. Try again in a little while.");
    }
    const demo = this.demo();
    const def = this.config.markets[marketKey];
    if (!def.mint) throw new UserFacingError("This market is not deployed yet.");
    const mint = new PublicKey(def.mint);
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const amount = BigInt(FAUCET_AMOUNTS[marketKey]) * 10n ** BigInt(def.decimals);

    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(demo.publicKey, ata, owner, mint),
      createMintToInstruction(mint, ata, demo.publicKey, amount)
    );
    const usdcMint = new PublicKey(this.config.usdcMint);
    const mintsUsdc = await getMint(this.chain.connection, usdcMint)
      .then((m) => m.mintAuthority?.equals(demo.publicKey) ?? false)
      .catch(() => false);
    if (mintsUsdc) {
      const usdcAta = getAssociatedTokenAddressSync(usdcMint, owner);
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(demo.publicKey, usdcAta, owner, usdcMint),
        createMintToInstruction(usdcMint, usdcAta, demo.publicKey, BigInt(FAUCET_INTEREST_USDC * 1e6))
      );
    }
    const balance = await this.chain.connection.getBalance(owner).catch(() => 0);
    const sendGas = balance < 0.01 * LAMPORTS_PER_SOL;
    if (sendGas) {
      tx.add(SystemProgram.transfer({ fromPubkey: demo.publicKey, toPubkey: owner, lamports: Math.round(FAUCET_GAS_SOL * LAMPORTS_PER_SOL) }));
    }
    const signature = await this.chain.connection.sendTransaction(tx, [demo]);
    await this.chain.connection.confirmTransaction(signature, "confirmed");
    this.faucetLast.set(owner.toBase58(), Date.now());
    return {
      symbol: def.symbol,
      amount: FAUCET_AMOUNTS[marketKey],
      mint: def.mint,
      signature,
      gasSol: sendGas ? FAUCET_GAS_SOL : 0,
      usdc: mintsUsdc ? FAUCET_INTEREST_USDC : 0,
    };
  }

  replayStatus(id: string): ReplayTrack | null {
    return this.replays.get(id) ?? null;
  }

  async replayAttack(): Promise<ReplayTrack> {
    if (Date.now() - this.replayLast < REPLAY_COOLDOWN_MS) {
      throw new UserFacingError("An attack replay just ran. Give it a few minutes, then try again.");
    }
    const demo = this.demo();
    const key = (Object.keys(this.config.markets) as MarketKey[]).find((k) => this.config.markets[k].longTail)!;
    const def = this.config.markets[key];
    if (!def.account) throw new UserFacingError("The replay market is not deployed on this network.");
    if ((await this.accounts.fetchMarketPaused(key)) === true) {
      throw new UserFacingError(
        `${def.symbol} is still paused from the last replay. The agent reopens it once the prices agree again (a few minutes).`
      );
    }
    this.replayLast = Date.now();
    replaySetupUntil = Date.now() + 90_000;

    try {
      // 1. The attacker gets about $3 of the token ready.
      const mint = new PublicKey(def.mint);
      const ata = getAssociatedTokenAddressSync(mint, demo.publicKey);
      const setup = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(demo.publicKey, ata, demo.publicKey, mint),
        createMintToInstruction(mint, ata, demo.publicKey, BigInt(REPLAY_COLLATERAL) * 10n ** BigInt(def.decimals))
      );
      const setupSig = await this.chain.connection.sendTransaction(setup, [demo]);
      await this.chain.connection.confirmTransaction(setupSig, "confirmed");

      // 2. The attacker pushes a manipulated price into the feed the naive lender trusts.
      const spikeSignature = await this.chain.program.methods
        .setReplayPrice(new BN(String(REPLAY_FAKE_PRICE_USD * 1e8)))
        .accountsPartial({ signer: demo.publicKey, config: this.chain.pda.config(), market: new PublicKey(def.account) })
        .signers([demo])
        .rpc();

      const track: ReplayTrack = {
        id: randomUUID(),
        stage: "waiting",
        spikeSignature,
        market: def.symbol,
        collateral: REPLAY_COLLATERAL,
        requestedUsdc: REPLAY_ASK_USDC,
        startedAt: new Date().toISOString(),
      };
      this.replays.set(track.id, track);

      // 3. ...and immediately asks for $500. The agent answers through its normal path.
      void this.underwrite
        .processLoanRequest({ marketKey: key, collateralAmount: REPLAY_COLLATERAL, requestedUsdc: REPLAY_ASK_USDC, borrower: demo.publicKey.toBase58() })
        .then((r) => {
          track.outcome = r.outcome;
          track.decision = r.decision;
          track.decisionSignature = r.signature;
          // An approval would be a transaction for the attacker to sign; the demo never signs it.
          track.stage = r.outcome === "approved" ? "failed" : "refused";
          if (r.outcome === "approved") track.message = "The agent approved the replayed attack; the demo did not sign it.";
        })
        .catch((err) => {
          console.error("[colending/replay] agent decision failed:", err);
          track.stage = "failed";
          track.message = "The agent could not answer just now. Please try again in a minute.";
        })
        .finally(() => {
          replaySetupUntil = Date.now() + 5_000;
        });
      return track;
    } catch (err) {
      replaySetupUntil = 0;
      throw err;
    }
  }
}
