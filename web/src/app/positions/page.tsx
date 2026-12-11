"use client";

import { useCallback, useEffect, useState } from "react";
import { PublicKey, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { RefreshCw } from "lucide-react";
import { EnrichedPosition } from "@ko-rema/shared";
import { fetchPositions } from "@/lib/api";
import { useWallet } from "@/components/WalletProvider";
import { buildRepayIx, explorer, PDA, shortKey, tokenBalance, readConfigAccount } from "@/lib/onchain";
import { Notice, PageHeader } from "@/components/ui";
import { PixelAgent, PixelWindow } from "@/components/art/PixelAgent";

export default function PositionsPage() {
  const { address, sendTransaction, connectWallet } = useWallet();
  const [positions, setPositions] = useState<EnrichedPosition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [repayingId, setRepayingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPositions();
      setPositions(res.positions);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleRepayOnChain(pos: EnrichedPosition) {
    if (!sendTransaction || !address) {
      await connectWallet();
      return;
    }
    if (pos.borrower !== address) {
      setError("Only the wallet that borrowed can repay this loan. Connect that wallet and try again.");
      return;
    }

    setRepayingId(pos.loanId);
    setError(null);
    try {
      // Principal plus interest to this second; a little margin for the seconds until it lands.
      const { usdcMint } = await readConfigAccount();
      const have = await tokenBalance(address, usdcMint, 6);
      if (have < pos.totalDebtUsdc + 0.001) {
        setError(`You need ${pos.totalDebtUsdc.toFixed(4)} USDC to repay and hold ${have.toFixed(4)}. Get test tokens on the Borrow page, then try again.`);
        return;
      }
      const owner = new PublicKey(address);
      const mint = new PublicKey(pos.collateralMint);
      const market = PDA.market(mint);
      const tx = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(mint, owner), owner, mint),
        await buildRepayIx(address, market.toBase58(), pos.collateralMint)
      );
      tx.feePayer = owner;
      await sendTransaction(tx);
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(
        /reject|denied|4001|cancel/i.test(msg)
          ? "You cancelled the repayment in your wallet."
          : "The repayment didn't go through. Check you hold enough USDC and a little test SOL for fees, then try again."
      );
    } finally {
      setRepayingId(null);
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader
        code="CL—03"
        meta="Read from the Colending program"
        title="Open"
        outline="positions"
        action={<RefreshButton onClick={load} loading={loading} />}
      >
        Every loan on the book, repriced continuously against real Jupiter exit
        liquidity. Health is measured against the exit value, not the oracle.
      </PageHeader>

      {error && (
        <Notice tone="warn" title="Could not load positions">
          {error}
        </Notice>
      )}

      {positions.length === 0 ? (
        <div className="blueprint box fade-up flex flex-col items-center gap-5 px-5 py-12 text-center sm:flex-row sm:justify-center sm:text-left">
          <PixelAgent lens mood="idle" className="h-20 w-auto shrink-0" />
          <PixelWindow title="LoanBook.sol" className="max-w-md">
            {loading ? "Reading on-chain positions..." : "No loans on the book yet."}
          </PixelWindow>
        </div>
      ) : (
        <>
          {/* Phone: one card per loan */}
          <ul className="space-y-4 md:hidden">
            {positions.map((pos, i) => (
              <li
                key={pos.loanId}
                className="box fade-up bg-paper"
                style={{ ["--d" as string]: `${i * 60}ms` }}
              >
                <div className="flex items-center justify-between border-b-[1.5px] border-ink bg-ink px-4 py-2.5 text-paper">
                  <span className="font-display text-2xl leading-none">#{pos.loanId}</span>
                  <span className="label">{pos.status}</span>
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-3 p-4 font-mono text-sm tabular-nums">
                  <Cell label="Collateral">
                    {pos.collateralAmount.toLocaleString()} {pos.collateralSymbol}
                  </Cell>
                  <Cell label="Debt (USDC)">${pos.totalDebtUsdc.toFixed(2)}</Cell>
                  <Cell label="Exit value">${pos.exitValueUsdc.toFixed(2)}</Cell>
                  <Cell label="Oracle value">
                    <span className="text-ink/60 line-through decoration-signal">
                      ${pos.oracleValueUsdc.toFixed(2)}
                    </span>
                  </Cell>
                  <Cell label="Exit health">
                    <Health pos={pos} />
                  </Cell>
                  <Cell label="Loan account">
                    <LoanLink account={pos.account} />
                  </Cell>
                </dl>
                {pos.status === "ACTIVE" && (
                  <div className="border-t-[1.5px] border-ink p-4">
                    <button
                      onClick={() => handleRepayOnChain(pos)}
                      disabled={repayingId === pos.loanId}
                      className="btn btn-borrow w-full"
                    >
                      {repayingId === pos.loanId ? "Repaying..." : "Repay on-chain"}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>

          {/* Tablet and desktop: the ledger */}
          <div className="box fade-up hidden overflow-x-auto bg-paper md:block">
            <table className="w-full text-left text-sm">
              <thead className="bg-ink text-paper">
                <tr className="label">
                  <th className="px-4 py-3.5 font-medium">Loan</th>
                  <th className="px-4 py-3.5 font-medium">Collateral</th>
                  <th className="px-4 py-3.5 font-medium">Debt (USDC)</th>
                  <th className="px-4 py-3.5 font-medium">Exit vs oracle value</th>
                  <th className="px-4 py-3.5 font-medium">Exit health</th>
                  <th className="px-4 py-3.5 font-medium">Loan account</th>
                  <th className="px-4 py-3.5 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="font-mono tabular-nums">
                {positions.map((pos) => (
                  <tr
                    key={pos.loanId}
                    className="border-t-[1.5px] border-ink transition-colors duration-200 hover:bg-paperDeep"
                  >
                    <td className="px-4 py-4">
                      <div className="font-display text-2xl leading-none">#{pos.loanId}</div>
                      <span className="label mt-1.5 inline-block text-ink/70">{pos.status}</span>
                    </td>
                    <td className="px-4 py-4">
                      {pos.collateralAmount.toLocaleString()} {pos.collateralSymbol}
                    </td>
                    <td className="px-4 py-4 font-semibold">${pos.totalDebtUsdc.toFixed(2)}</td>
                    <td className="px-4 py-4">
                      <div className="font-semibold">${pos.exitValueUsdc.toFixed(2)} exit</div>
                      <div className="mt-0.5 text-[11px] text-ink/65">
                        ${pos.oracleValueUsdc.toFixed(2)} oracle (
                        {(pos.haircutBps / 100).toFixed(2)}% haircut)
                      </div>
                    </td>
                    <td className="px-4 py-4">
                      <Health pos={pos} />
                    </td>
                    <td className="px-4 py-4 text-xs text-ink/75"><LoanLink account={pos.account} /></td>
                    <td className="px-4 py-4 text-right">
                      {pos.status === "ACTIVE" && (
                        <button
                          onClick={() => handleRepayOnChain(pos)}
                          disabled={repayingId === pos.loanId}
                          className="btn btn-borrow !px-3 !py-2"
                        >
                          {repayingId === pos.loanId ? "Repaying..." : "Repay on-chain"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function RefreshButton({ onClick, loading }: { onClick: () => void; loading: boolean }) {
  return (
    <button onClick={onClick} className="btn btn-ghost shrink-0 !px-3 !py-2">
      <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
      Refresh
    </button>
  );
}

function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="label text-ink/65">{label}</dt>
      <dd className="mt-1.5">{children}</dd>
    </div>
  );
}

function Health({ pos }: { pos: EnrichedPosition }) {
  if (pos.status !== "ACTIVE") return <span className="text-ink/50">—</span>;
  const tone =
    pos.exitHealthFactor < 1.05 ? "chip-stop" : pos.exitHealthFactor < 1.25 ? "chip-warn" : "chip-ok";
  return <span className={`chip !text-xs ${tone}`}>{pos.exitHealthFactor.toFixed(2)}x</span>;
}

function LoanLink({ account }: { account: string }) {
  if (!account) return <span className="break-all text-xs">—</span>;
  return (
    <a href={explorer("account", account)} target="_blank" rel="noreferrer" className="break-all text-xs underline underline-offset-4 hover:text-signal">
      {shortKey(account)}
    </a>
  );
}
