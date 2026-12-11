/**
 * Any lender, not only Ko-Rema, can read a borrower's credit from chain. Ko-Rema writes each
 * borrower's loan history to a BorrowerCredit account derived from their wallet
 * (seeds "borrower" + wallet), after every loan. Only the agent can write it and it cannot be
 * moved to another wallet. No key needed: this reads the public account, then shows how an
 * example outside lender could change its own offer from it.
 *
 *   npm run credit -- <wallet> [--cluster devnet|localnet]
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { Program } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import { CREDIT_TIER_NAMES, defaultRpcUrl, KO_REMA_IDL, KO_REMA_PROGRAM_ID, KoRema, pdas, solscanUrl } from "@ko-rema/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const cluster = (arg("cluster") ?? process.env.SOLANA_CLUSTER ?? "devnet") as "devnet" | "localnet";
const deploymentFile = path.join(ROOT, "deployments", `${cluster}.json`);
const deployment = fs.existsSync(deploymentFile) ? JSON.parse(fs.readFileSync(deploymentFile, "utf8")) : {};
const wallet = process.argv.slice(2).find((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--")) ?? deployment.demoBorrower;
if (!wallet) {
  console.error("Usage: npm run credit -- <wallet> [--cluster devnet|localnet]");
  process.exit(1);
}

// An example outside lender's own rule. Ko-Rema uses its own numbers; any lender can pick theirs.
const EXAMPLE_BASE_LTV = 50;
const EXAMPLE_ADJUST: Record<string, number> = { strong: 5, good: 2, new: 0, impaired: -20 };

const connection = new Connection(arg("rpc") ?? process.env.SOLANA_RPC_URL ?? defaultRpcUrl(cluster), "confirmed");
const programId = new PublicKey(deployment.programId ?? KO_REMA_PROGRAM_ID);
const program = new Program<KoRema>({ ...KO_REMA_IDL, address: programId.toBase58() } as KoRema, { connection } as never);
const owner = new PublicKey(wallet);
const account = pdas(programId).credit(owner);

console.log(`Borrower ${owner.toBase58()} on ${cluster}`);
console.log(`Credit account ${account.toBase58()}  ${solscanUrl("account", account.toBase58(), cluster)}`);
const c = await program.account.borrowerCredit.fetchNullable(account);
if (!c) {
  console.log("No credit account yet: this wallet has not borrowed from Ko-Rema. Treated as new.");
  console.log(`Example lender: ${EXAMPLE_BASE_LTV}% LTV.`);
  process.exit(0);
}
const tier = CREDIT_TIER_NAMES[c.tier] ?? "new";
const recent = Array.from(c.recent as number[])
  .map((o) => (o === 1 ? "repaid" : o === 2 ? "liquidated" : ""))
  .filter(Boolean);
console.log(`  bound to      ${c.wallet.toBase58()} ${c.wallet.equals(owner) ? "(this wallet)" : "(MISMATCH)"}`);
console.log(`  tier          ${tier}`);
console.log(`  loans repaid  ${c.loansRepaid}`);
console.log(`  liquidated    ${c.loansLiquidated}`);
console.log(`  recent        ${recent.join(", ") || "none"}`);
console.log(`  last loan     #${c.lastLoanId.toString()}`);
console.log(`  updated       ${new Date(Number(c.updatedAt.toString()) * 1000).toISOString()}`);
console.log(`\nExample lender: ${EXAMPLE_BASE_LTV}% base LTV ${EXAMPLE_ADJUST[tier] >= 0 ? "+" : ""}${EXAMPLE_ADJUST[tier]} for a ${tier} borrower = ${EXAMPLE_BASE_LTV + EXAMPLE_ADJUST[tier]}% LTV.`);
process.exit(0);
