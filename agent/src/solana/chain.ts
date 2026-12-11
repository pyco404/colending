import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import bs58 from "bs58";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { DecisionRecord, KO_REMA_IDL, KoRema, MEMO_PROGRAM_ID, pdas } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";

/** Compute budget for a decision transaction: memo bytes at a generous per-byte rate plus the program calls. */
export function computeUnitsFor(memo: string, programIxs: number): number {
  const units = 50_000 + Buffer.byteLength(memo) * 400 + programIxs * 250_000;
  return Math.min(1_400_000, units);
}

/** Parses a keypair from a JSON byte array, a base58 secret, or a path to a keypair file. */
export function parseKeypair(raw: string): Keypair | null {
  const s = raw.trim();
  if (!s) return null;
  try {
    if (s.startsWith("[")) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s)));
    // A file path: as given, or relative to the repo root (the agent runs from agent/).
    const file = [s, path.resolve(process.cwd(), "..", s)].find((f) => fs.existsSync(f));
    if (file) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
    return Keypair.fromSecretKey(bs58.decode(s));
  } catch {
    throw new Error("A Solana keypair in the environment could not be read (JSON array, base58, or a file path).");
  }
}

/** Read-only wallet for a provider that never signs. */
class ReadOnlyWallet implements Wallet {
  readonly payer = Keypair.generate();
  get publicKey() {
    return this.payer.publicKey;
  }
  async signTransaction<T>(): Promise<T> {
    throw new Error("read-only");
  }
  async signAllTransactions<T>(): Promise<T[]> {
    throw new Error("read-only");
  }
}

/** Largest legacy transaction Solana accepts. */
export const MAX_TX_BYTES = 1232;

export interface PublishedDecision {
  /** Transaction signature that carries the memo (and the action, when there is one). */
  signature: string;
  /** What the memo says on chain. */
  memo: string;
  /** sha256 of the full decision JSON. */
  sha256: string;
  /** True when the full JSON did not fit and the memo carries the compact form plus the hash. */
  compact: boolean;
  record: DecisionRecord;
}

/** Full decisions, by hash, for records whose memo had to be compacted (kept in memory and on disk). */
const fullDecisions = new Map<string, DecisionRecord>();
const DECISIONS_DIR = path.resolve(process.env.DECISIONS_DIR || "data/decisions");

function keepFullDecision(sha256: string, record: DecisionRecord): void {
  fullDecisions.set(sha256, record);
  try {
    fs.mkdirSync(DECISIONS_DIR, { recursive: true });
    fs.writeFileSync(path.join(DECISIONS_DIR, `${sha256}.json`), JSON.stringify(record));
  } catch {
    /* memory copy still serves it */
  }
}

export function storedDecision(sha256: string): DecisionRecord | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const hit = fullDecisions.get(sha256);
  if (hit) return hit;
  try {
    return JSON.parse(fs.readFileSync(path.join(DECISIONS_DIR, `${sha256}.json`), "utf8")) as DecisionRecord;
  } catch {
    return null;
  }
}

function memoIx(signer: PublicKey, text: string): TransactionInstruction {
  return new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [{ pubkey: signer, isSigner: true, isWritable: false }],
    data: Buffer.from(text, "utf8"),
  });
}

/**
 * Picks the memo text: the full JSON if it fits in the transaction, otherwise a compact record with
 * the sha256 of the full JSON (the full record stays readable at /api/decisions/<sha256>).
 */
export function encodeDecisionMemo(
  record: DecisionRecord,
  fits: (memo: string) => boolean
): { memo: string; sha256: string; compact: boolean } {
  const full = JSON.stringify(record);
  const sha256 = createHash("sha256").update(full).digest("hex");
  if (fits(full)) return { memo: full, sha256, compact: false };
  keepFullDecision(sha256, record);
  const p = record.payload as Record<string, unknown>;
  const base: Record<string, unknown> = {
    protocol: record.protocol,
    version: record.version,
    eventType: record.eventType,
    market: record.market,
    timestamp: record.timestamp,
    ...(record.loanId !== undefined ? { loanId: record.loanId } : {}),
    ...(p.action !== undefined ? { action: p.action } : {}),
    ...(p.approvedUsdc !== undefined ? { approvedUsdc: p.approvedUsdc } : {}),
    ...(p.spotDivergenceBps !== undefined ? { spotDivergenceBps: p.spotDivergenceBps } : {}),
    sha256,
  };
  let rationale = record.rationale;
  for (;;) {
    const memo = JSON.stringify({ ...base, rationale });
    if (fits(memo) || rationale.length === 0) return { memo, sha256, compact: true };
    rationale = rationale.length > 40 ? `${rationale.slice(0, Math.floor(rationale.length * 0.8))}...` : "";
  }
}

/**
 * The agent's connection to the chain: reads program accounts, writes decisions as SPL Memos in the
 * same transaction as (and right before) every action it signs.
 */
export class Chain {
  readonly connection: Connection;
  readonly program: Program<KoRema>;
  readonly agent: Keypair | null;
  readonly demo: Keypair | null;
  readonly pda: ReturnType<typeof pdas>;

  constructor(readonly config: AgentConfig) {
    this.connection = new Connection(config.rpcUrl, "confirmed");
    this.agent = parseKeypair(config.agentSecret);
    this.demo = parseKeypair(config.demoSecret);
    const wallet: Wallet = this.agent ? new SimpleWallet(this.agent) : new ReadOnlyWallet();
    const provider = new AnchorProvider(this.connection, wallet, { commitment: "confirmed" });
    const idl = { ...KO_REMA_IDL, address: config.programId } as KoRema;
    this.program = new Program<KoRema>(idl, provider);
    this.pda = pdas(this.program.programId);
  }

  isWritable(): boolean {
    return this.agent !== null && Boolean(this.config.usdcMint);
  }

  requireAgent(): Keypair {
    if (!this.agent) throw new Error("The agent key is not configured. Set SOLANA_AGENT_KEYPAIR in .env.");
    return this.agent;
  }

  /**
   * Builds [...pre, memo(decision), ...ixs] with the memo sized to fit. The memo is always the
   * instruction right before the program call, which the program checks.
   */
  private async buildWithMemo(
    record: DecisionRecord,
    ixs: TransactionInstruction[],
    feePayer: PublicKey,
    signerCount: number,
    pre: TransactionInstruction[] = []
  ): Promise<{ tx: Transaction; encoded: ReturnType<typeof encodeDecisionMemo> }> {
    const agent = this.requireAgent();
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash("confirmed");
    const make = (memo: string) => {
      const tx = new Transaction({ feePayer, blockhash, lastValidBlockHeight });
      // Memo v2 validates and logs every byte; a near-full memo costs more than the default 200k units.
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitsFor(memo, ixs.length) }));
      tx.add(...pre, memoIx(agent.publicKey, memo), ...ixs);
      return tx;
    };
    const fits = (memo: string) => {
      try {
        const msg = make(memo).serializeMessage();
        return msg.length + 1 + 64 * signerCount <= MAX_TX_BYTES;
      } catch {
        return false;
      }
    };
    const encoded = encodeDecisionMemo(record, fits);
    return { tx: make(encoded.memo), encoded };
  }

  /** DecisionLogger: memo alone, or memo right before the instructions it explains. */
  publish(record: DecisionRecord, ixs: TransactionInstruction[] = []): Promise<PublishedDecision> {
    return this.sendDecision(record, ixs);
  }

  /** Memo + instructions, signed and paid by the agent, sent and confirmed. */
  async sendDecision(
    record: DecisionRecord,
    ixs: TransactionInstruction[] = [],
    pre: TransactionInstruction[] = []
  ): Promise<PublishedDecision> {
    const agent = this.requireAgent();
    const { tx, encoded } = await this.buildWithMemo(record, ixs, agent.publicKey, 1, pre);
    tx.sign(agent);
    const signature = await this.connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
    await this.connection.confirmTransaction(
      { signature, blockhash: tx.recentBlockhash!, lastValidBlockHeight: tx.lastValidBlockHeight! },
      "confirmed"
    );
    return { signature, memo: encoded.memo, sha256: encoded.sha256, compact: encoded.compact, record };
  }

  /**
   * Memo + instructions that another wallet must also sign (the borrower pays the fee). The agent
   * signs first and hands back the transaction; nothing is on chain until the borrower signs and sends.
   */
  async partiallySignedDecision(
    record: DecisionRecord,
    ixs: TransactionInstruction[],
    feePayer: PublicKey,
    pre: TransactionInstruction[] = []
  ): Promise<{ transaction: string; memo: string; sha256: string; compact: boolean; lastValidBlockHeight: number }> {
    const agent = this.requireAgent();
    const { tx, encoded } = await this.buildWithMemo(record, ixs, feePayer, 2, pre);
    tx.partialSign(agent);
    return {
      transaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
      memo: encoded.memo,
      sha256: encoded.sha256,
      compact: encoded.compact,
      lastValidBlockHeight: tx.lastValidBlockHeight!,
    };
  }

  /** The agent's public key: from its keypair, or from the deployment when this process cannot sign. */
  agentPublicKey(): PublicKey | null {
    if (this.agent) return this.agent.publicKey;
    return this.config.agentPubkey ? new PublicKey(this.config.agentPubkey) : null;
  }
}

class SimpleWallet implements Wallet {
  constructor(readonly payer: Keypair) {}
  get publicKey() {
    return this.payer.publicKey;
  }
  async signTransaction<T extends Transaction | import("@solana/web3.js").VersionedTransaction>(tx: T): Promise<T> {
    if (tx instanceof Transaction) tx.partialSign(this.payer);
    else tx.sign([this.payer]);
    return tx;
  }
  async signAllTransactions<T extends Transaction | import("@solana/web3.js").VersionedTransaction>(txs: T[]): Promise<T[]> {
    return Promise.all(txs.map((t) => this.signTransaction(t)));
  }
}
