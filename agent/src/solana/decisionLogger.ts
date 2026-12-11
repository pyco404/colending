import { TransactionInstruction } from "@solana/web3.js";
import { DecisionRecord } from "@ko-rema/shared";
import { PublishedDecision } from "./chain.js";

/**
 * Writes a decision as an SPL Memo, alone or right before the instructions it explains, in one
 * agent-signed transaction. Implemented by Chain; an interface so the lab and tests can stub it.
 */
export interface DecisionLogger {
  isWritable(): boolean;
  publish(record: DecisionRecord, ixs?: TransactionInstruction[]): Promise<PublishedDecision>;
}
