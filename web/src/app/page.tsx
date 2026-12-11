"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Transaction } from "@solana/web3.js";
import { ArrowRight, Check, ExternalLink, Loader2 } from "lucide-react";
import { MARKET_KEYS, MarketKey, SOLANA_MARKETS, ValuationDecision } from "@ko-rema/shared";
import {
  fetchMarkets,
  fetchPositions,
  fetchQuote,
  fetchReplay,
  MarketWithAccount,
  requestBorrow,
  requestFaucet,
  startAttackReplay,
} from "@/lib/api";
import { CLUSTER, explorer, getConnection, MarketAccountView, readMarketAccount, shortKey, tokenBalance } from "@/lib/onchain";
import { reasonSentence, verdictHeadline } from "@/lib/plain";
import { useWallet } from "@/components/WalletProvider";
import { ExitSheet } from "@/components/art/ExitSheet";
import { BorrowBand } from "@/components/art/BorrowBand";
import { PixelAgent, PixelWindow, type AgentMood } from "@/components/art/PixelAgent";
import { AgentActivity, HowItDecides } from "@/components/HowItDecides";
import { ClosingCta, EnsSection, Faq, MainnetProof, UseItSection } from "@/components/LandingSections";
import { Corners, DataBox, Notice } from "@/components/ui";
import { Reveal } from "@/lib/motion";

/** A sensible first ask per market (prices differ by orders of magnitude). */
const DEFAULT_ASK: Record<MarketKey, { collateral: string; usdc: string }> = {
  sol: { collateral: "10", usdc: "300" },
  jitosol: { collateral: "10", usdc: "400" },
  jup: { collateral: "3000", usdc: "300" },
  orca: { collateral: "600", usdc: "200" },
};

/** Turns wallet and chain errors into one plain sentence for the page. */
function plainTxError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/user (rejected|denied)|ACTION_REJECTED|4001/i.test(msg)) return "You cancelled the request in your wallet.";
  if (/insufficient (funds|balance)|INSUFFICIENT_PAYER_BALANCE/i.test(msg)) {
    return "Your wallet doesn't have enough devnet SOL for fees. Get test tokens first.";
  }
  if (/MarketPaused/i.test(msg)) return "This market is paused right now, so new loans can't be opened.";
  if (/blockhash|expired|BlockheightExceeded/i.test(msg)) return "The agent's approval expired before it was signed. Ask again.";
  if (/TransferFailed|transfer amount exceeds|insufficient funds|balance|0x1\b/i.test(msg)) {
    return "Your wallet doesn't hold enough of this collateral. Get test tokens first.";
  }
  if (/network|cluster|genesis/i.test(msg)) return `Switch your wallet to Solana ${CLUSTER} and try again.`;
  return "The request didn't go through. Please try again.";
}

const THINKING = [
  "Asking Coinbase, KuCoin, Gate and MEXC for the price",
  "Asking Jupiter what your amount really sells for",
  "Working out what it would cost to fake this price",
  "Checking your credit account on Solana",
  "The AI is choosing terms inside the rulebook",
];

/** request: the agent decides. approve: you sign in your wallet. deciding: confirming on Solana. */
type LoanStage = "request" | "approve" | "deciding" | "approved" | "rejected" | "failed";
interface LoanTrack {
  stage: LoanStage;
  symbol: string;
  collateral: string;
  /** The loan transaction (decision memo + deposit_and_borrow), once sent. */
  borrowTx?: string;
  loanId?: number;
  approvedUsdc?: number;
  /** The transaction holding the agent's reason (the loan itself, or the refusal memo). */
  reasonTx?: string;
  message?: string;
}

type ReplayStage = "starting" | "waiting" | "refused" | "failed";
interface ReplayTrack {
  stage: ReplayStage;
  id?: string;
  market?: string;
  collateral?: number;
  requestedUsdc?: number;
  spikeTx?: string;
  reasonTx?: string;
  message?: string;
}

export default function BorrowPage() {
  const { address, signTransaction, error: walletError, connectWallet } = useWallet();
  const [markets, setMarkets] = useState<MarketWithAccount[]>([]);
  const [marketKey, setMarketKey] = useState<MarketKey>("sol");
  const [marketAccount, setMarketAccount] = useState<MarketAccountView | null>(null);
  const [accountReadError, setAccountReadError] = useState<string | null>(null);

  const [collateralAmount, setCollateralAmount] = useState<string>(DEFAULT_ASK.sol.collateral);
  const [requestedUsdc, setRequestedUsdc] = useState<string>(DEFAULT_ASK.sol.usdc);
  const [decision, setDecision] = useState<ValuationDecision | null>(null);
  const [loadingQuote, setLoadingQuote] = useState(false);
  const [thinkStep, setThinkStep] = useState(0);
  const [apiError, setApiError] = useState<string | null>(null);

  const [balance, setBalance] = useState<number | null>(null);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [faucetNote, setFaucetNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [loan, setLoan] = useState<LoanTrack | null>(null);
  const [replay, setReplay] = useState<ReplayTrack | null>(null);
  const loanRef = useRef<HTMLDivElement>(null);

  const sym = SOLANA_MARKETS[marketKey].symbol;
  const selectedAccount = markets.find((m) => m.key === marketKey)?.account ?? "";

  // The market's own account on Solana, read in the browser: the pause switch the program enforces.
  const loadMarketAccount = useCallback(async () => {
    if (!selectedAccount) return;
    try {
      const rec = await readMarketAccount(selectedAccount);
      setMarketAccount(rec);
      setAccountReadError(null);
    } catch {
      setMarketAccount((prev) => (prev?.account === selectedAccount ? prev : null));
      setAccountReadError(`Couldn't read the ${sym} market account from Solana just now.`)
    }
  }, [selectedAccount, sym]);

  const loadMarkets = useCallback(async () => {
    try {
      const res = await fetchMarkets();
      setMarkets(res.markets);
      setApiError(null);
    } catch (err) {
      setApiError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const quoteSeq = useRef(0);
  const refreshQuote = useCallback(async () => {
    const seq = ++quoteSeq.current;
    const col = Number(collateralAmount);
    const req = Number(requestedUsdc);
    if (!Number.isFinite(col) || col <= 0 || !Number.isFinite(req) || req <= 0) {
      setDecision(null);
      return;
    }
    setLoadingQuote(true);
    try {
      const res = await fetchQuote({ marketKey, collateralAmount: col, requestedUsdc: req, borrower: address ?? undefined });
      // An older answer (for an amount you have since changed) never replaces a newer one.
      if (seq !== quoteSeq.current) return;
      setDecision(res.decision);
      setApiError(null);
    } catch (err) {
      if (seq !== quoteSeq.current) return;
      setDecision(null);
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === quoteSeq.current) setLoadingQuote(false);
    }
  }, [marketKey, collateralAmount, requestedUsdc, address]);

  useEffect(() => {
    loadMarketAccount();
  }, [loadMarketAccount]);
  useEffect(() => {
    loadMarkets();
  }, [loadMarkets]);
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      loadMarketAccount();
      loadMarkets();
    }, 10_000);
    return () => clearInterval(t);
  }, [loadMarketAccount, loadMarkets]);
  useEffect(() => {
    const t = setTimeout(refreshQuote, 350);
    return () => clearTimeout(t);
  }, [refreshQuote]);

  // Walk through the agent's checks while it works, so the wait shows what it is doing.
  useEffect(() => {
    if (!loadingQuote) return;
    setThinkStep(0);
    const t = setInterval(() => setThinkStep((s) => Math.min(s + 1, THINKING.length - 1)), 1100);
    return () => clearInterval(t);
  }, [loadingQuote]);

  const activeMarket = markets.find((m) => m.key === marketKey);
  const marketPaused = (marketAccount?.account === selectedAccount ? marketAccount?.status : activeMarket?.status) === "paused";

  const loadBalance = useCallback(async () => {
    if (!address || !activeMarket?.mint) {
      setBalance(null);
      return;
    }
    try {
      setBalance(await tokenBalance(address, activeMarket.mint, activeMarket.decimals));
    } catch {
      setBalance((prev) => prev ?? 0);
    }
  }, [address, activeMarket]);

  useEffect(() => {
    loadBalance();
  }, [loadBalance]);

  // Follow the replayed attack until the agent has refused it.
  useEffect(() => {
    if (!replay || replay.stage !== "waiting" || !replay.id) return;
    let alive = true;
    const t = setInterval(async () => {
      try {
        const r = await fetchReplay(replay.id!);
        if (!alive || r.stage === "waiting") return;
        setReplay((cur) =>
          cur && {
            ...cur,
            stage: r.stage === "refused" ? "refused" : "failed",
            reasonTx: r.decisionSignature,
            message: r.message,
          }
        );
        if (r.stage === "refused") loadMarketAccount();
      } catch {
        /* keep polling */
      }
    }, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [replay, loadMarketAccount]);

  async function handleOnChainRequest() {
    if (marketPaused) return;
    if (!signTransaction || !address) {
      await connectWallet();
      return;
    }
    if (!activeMarket) {
      setLoan({ stage: "failed", symbol: sym, collateral: collateralAmount, message: "We could not read the market just now. Try again in a few seconds." });
      return;
    }
    const base: LoanTrack = { stage: "request", symbol: sym, collateral: collateralAmount };
    setLoan(base);
    setTimeout(() => loanRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
    try {
      // 1. The agent decides. Approved: it returns the loan transaction, co-signed for the size it approved.
      const answer = await requestBorrow({
        marketKey,
        collateralAmount: Number(collateralAmount),
        requestedUsdc: Number(requestedUsdc),
        borrower: address,
      });
      setDecision(answer.decision);
      if (answer.outcome !== "approved" || !answer.transaction) {
        setLoan({ ...base, stage: "rejected", reasonTx: answer.signature });
        if (answer.outcome === "paused") loadMarketAccount();
        return;
      }
      // 2. You sign: your collateral goes into the program's vault, the USDC comes to you.
      setLoan({ ...base, stage: "approve", approvedUsdc: answer.decision.approvedUsdc });
      const tx = Transaction.from(Uint8Array.from(atob(answer.transaction), (c) => c.charCodeAt(0)));
      const signed = await signTransaction(tx);
      setLoan({ ...base, stage: "deciding", approvedUsdc: answer.decision.approvedUsdc });
      // 3. Send and confirm.
      const connection = getConnection();
      const sig = await connection.sendRawTransaction(signed.serialize());
      setLoan({ ...base, stage: "deciding", approvedUsdc: answer.decision.approvedUsdc, borrowTx: sig });
      const latest = await connection.getLatestBlockhash("confirmed");
      const res = await connection.confirmTransaction(
        { signature: sig, blockhash: tx.recentBlockhash!, lastValidBlockHeight: answer.lastValidBlockHeight ?? latest.lastValidBlockHeight },
        "confirmed"
      );
      if (res.value.err) throw new Error(JSON.stringify(res.value.err));
      const mine = await fetchPositions(address).catch(() => null);
      const pos = mine?.positions.find((p) => p.marketKey === marketKey && p.status === "ACTIVE");
      setLoan({
        ...base,
        stage: "approved",
        approvedUsdc: pos?.principalUsdc ?? answer.decision.approvedUsdc,
        loanId: pos?.loanId,
        borrowTx: sig,
        reasonTx: sig,
      });
      loadBalance();
      loadMarkets();
    } catch (err) {
      setLoan((l) => ({ ...(l ?? base), stage: "failed", message: plainTxError(err) }));
    }
  }

  /** Reads the wallet's balance of the selected collateral straight from the chain, or null if it can't. */
  async function readBalance(): Promise<number | null> {
    if (!address || !activeMarket?.mint) return null;
    try {
      return await tokenBalance(address, activeMarket.mint, activeMarket.decimals);
    } catch {
      return null;
    }
  }

  async function handleFaucet() {
    if (!address) {
      await connectWallet();
      return;
    }
    setFaucetBusy(true);
    setFaucetNote(null);
    const before = (await readBalance()) ?? 0;
    try {
      const r = await requestFaucet({ address, marketKey });
      setFaucetNote({
        ok: true,
        text: `${r.amount.toLocaleString("en-US")} test ${r.symbol}${r.usdc > 0 ? `, ${r.usdc} test USDC for interest` : ""}${r.gasSol > 0 ? ` and ${r.gasSol} SOL for fees` : ""} are in your wallet. Now ask for a loan below.`,
      });
      [3000, 7000, 12000].forEach((ms) => setTimeout(loadBalance, ms));
    } catch (err) {
      // Minting and sending gas takes a few seconds on chain, and a slow connection can drop before the
      // agent answers even though the tokens were sent. Check the wallet itself before calling it a failure.
      let after: number | null = null;
      for (let i = 0; i < 10; i++) {
        await new Promise((z) => setTimeout(z, 3000));
        after = await readBalance();
        if (after != null && after > before) break;
      }
      if (after != null && after > before) {
        setBalance(after);
        setFaucetNote({
          ok: true,
          text: `${Math.round(after - before).toLocaleString("en-US")} test ${sym} are in your wallet, with a little SOL for fees. Now ask for a loan below.`,
        });
      } else {
        setFaucetNote({ ok: false, text: err instanceof Error ? err.message : "Please try again in a minute." });
      }
    } finally {
      setFaucetBusy(false);
    }
  }

  async function handleReplay() {
    setReplay({ stage: "starting" });
    try {
      const r = await startAttackReplay();
      setReplay({
        stage: r.stage === "waiting" ? "waiting" : r.stage === "refused" ? "refused" : "failed",
        id: r.id,
        market: r.market,
        collateral: r.collateral,
        requestedUsdc: r.requestedUsdc,
        spikeTx: r.spikeSignature,
        reasonTx: r.decisionSignature,
        message: r.message,
      });
    } catch (err) {
      setReplay({ stage: "failed", message: err instanceof Error ? err.message : "Please try again in a minute." });
    }
  }

  const mood: AgentMood = loadingQuote && !decision
    ? "idle"
    : !decision
      ? "idle"
      : decision.action === "REJECT"
        ? "stop"
        : decision.action === "DOWNSIZE_APPROVE"
          ? "warn"
          : "ok";
  const headline = decision
    ? verdictHeadline(decision)
    : loadingQuote
      ? "Thinking..."
      : apiError
        ? "The agent is waking up"
        : "Enter an amount to ask the agent";

  const hasTokens = (balance ?? 0) > 0;
  const steps = [
    { label: "Connect a wallet", done: !!address },
    { label: `Get free test ${sym}`, done: hasTokens },
    { label: "Ask the agent", done: !!decision },
    { label: "Sign and receive USDC", done: loan?.stage === "approved" },
  ];
  const offer = decision && decision.action !== "REJECT" ? decision.approvedUsdc : 0;

  return (
    <div className="space-y-10 sm:space-y-14">
      {/* Poster */}
      <section className="grid items-start gap-8 lg:grid-cols-12 lg:gap-10">
        <div className="lg:col-span-7">
          <div className="label fade-in flex flex-wrap items-center gap-x-4 gap-y-2 text-ink/80">
            <span className="bg-ink px-2 py-1 text-paper">CL—01</span>
            <span>Autonomous credit agent</span>
            <span className="inline-flex items-center gap-2 text-signal">
              <span className="h-2 w-2 bg-signal" />
              Rulebook on Solana
            </span>
          </div>

          <h1 className="mt-6 font-display text-[clamp(2.9rem,12.6vw,6.4rem)] uppercase leading-[0.98] lg:text-[clamp(4rem,7.9vw,6.4rem)]">
            <span className="line-mask">
              <span>Lend against</span>
            </span>
            <span className="line-mask">
              <span style={{ ["--d" as string]: "110ms" }}>the exit,</span>
            </span>
            <span className="line-mask relative !inline-block align-top">
              <span className="outline-text" style={{ ["--d" as string]: "220ms" }}>
                not the price.
              </span>
              <span
                className="strike absolute left-0 top-[52%] h-[0.075em] w-full bg-signal"
                aria-hidden
              />
            </span>
          </h1>

          <p
            className="fade-up mt-7 max-w-[58ch] text-base leading-relaxed text-ink/85 sm:text-[17px]"
            style={{ ["--d" as string]: "500ms" }}
          >
            An oracle can lie. A market can&apos;t. Colending lends USDC against SOL, jitoSOL, JUP and
            ORCA, and values that collateral at what it would actually sell for on Jupiter
            right now. An AI agent sets the terms inside fixed safety limits and writes every
            decision to Solana before it acts.
          </p>

          <div
            className="fade-up mt-8 grid gap-3 sm:grid-cols-3"
            style={{ ["--d" as string]: "650ms" }}
          >
            <DataBox label="Collateral value" value="min(oracle, exit)" />
            <DataBox label="Decision log" value="SPL Memo" />
            <DataBox label="Circuit breaker" value="Market PDA" invert />
          </div>

          <div
            className="fade-up mt-8 flex flex-wrap items-center gap-x-6 gap-y-4"
            style={{ ["--d" as string]: "800ms" }}
          >
            <a href="#borrow" className="btn btn-borrow">
              Get a quote
              <ArrowRight className="h-4 w-4" />
            </a>
            <a href="/lab" className="btn">
              Try to fool it
            </a>
            <a
              href="/logs"
              className="label underline decoration-signal decoration-2 underline-offset-[6px] hover:text-signal"
            >
              Read the audit log
            </a>
          </div>
        </div>

        <div className="relative mx-auto w-full max-w-[520px] lg:col-span-5 lg:max-w-none">
          <div className="relative p-2.5">
            <Corners />
            <ExitSheet className="block h-auto w-full shadow-hardLg" />
          </div>
          <p className="label mt-3 flex justify-between text-ink/70">
            <span>Fig. 01—02</span>
            <span>How a loan is priced</span>
          </p>
        </div>
      </section>

      <Reveal>
        <HowItDecides />
      </Reveal>

      <Reveal>
        <AgentActivity />
      </Reveal>

      {marketPaused && (
        <div role="alert" className="box fade-up overflow-hidden bg-signal text-paper">
          <div className="hazard hazard-slide h-3 w-full text-ink" aria-hidden />
          <div className="flex items-start gap-4 p-4 sm:p-5">
            <PixelAgent mood="stop" className="h-14 w-auto shrink-0" />
            <div>
              <div className="font-display text-3xl uppercase leading-none sm:text-4xl">{sym} is paused.</div>
              <p className="mt-2 max-w-[70ch] text-[15px] leading-relaxed">
                The agent saw a price it did not trust and switched {sym} off in its market account on
                Solana, which the program enforces. It reopens by itself once the prices agree again. Pick another
                market to borrow now.
              </p>
            </div>
          </div>
        </div>
      )}

      <Reveal>
        <BorrowBand />
      </Reveal>

      {walletError && (
        <Notice tone="stop" title="Wallet">
          {walletError}
        </Notice>
      )}

      <section id="borrow" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b-[1.5px] border-ink pb-3">
          <h2 className="font-display text-4xl uppercase leading-none sm:text-5xl">Borrow on {CLUSTER}</h2>
          <span className="label text-ink/70">Free test tokens. Real agent. Real Solana transactions.</span>
        </div>

        <ol className="grid grid-cols-2 gap-px border-[1.5px] border-ink bg-ink sm:grid-cols-4">
          {steps.map((s, i) => (
            <li key={s.label} className={`flex items-center gap-2.5 px-3.5 py-3 ${s.done ? "bg-ink text-paper" : "bg-paper"}`}>
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center border-[1.5px] font-mono text-[11px] ${s.done ? "border-paper bg-borrow text-ink" : "border-ink"}`}>
                {s.done ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </span>
              <span className="text-[13px] font-semibold leading-tight">{s.label}</span>
            </li>
          ))}
        </ol>

        <div className="grid gap-6 lg:grid-cols-12">
          {/* Left: what you put in */}
          <div className="box space-y-5 bg-paper p-5 sm:p-6 lg:col-span-5">
            <div className="grid grid-cols-4" role="radiogroup" aria-label="Collateral market">
              {MARKET_KEYS.map((k) => {
                const m = markets.find((x) => x.key === k);
                const selected = marketKey === k;
                return (
                  <button
                    key={k}
                    id={`market-${k}`}
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      if (k !== marketKey) {
                        setMarketKey(k);
                        setCollateralAmount(DEFAULT_ASK[k].collateral);
                        setRequestedUsdc(DEFAULT_ASK[k].usdc);
                        setDecision(null);
                        setFaucetNote(null);
                      }
                    }}
                    className={`-ml-[1.5px] border-[1.5px] border-ink p-3 text-left transition-colors duration-200 first:ml-0 ${
                      selected ? "bg-ink text-paper" : "bg-paper hover:bg-paperDeep"
                    }`}
                  >
                    <div className="font-display text-xl uppercase leading-none">{SOLANA_MARKETS[k].symbol}</div>
                    <div className={`mt-1.5 font-mono text-[11px] ${selected ? "text-paper/75" : "text-ink/65"}`}>
                      {m ? `$${m.exitPriceUsd.toFixed(4)}` : "loading..."}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Wallet and test tokens */}
            <div className="border-[1.5px] border-ink p-4">
              {!address ? (
                <>
                  <p className="text-[14px] leading-relaxed">Connect Phantom or Solflare on Solana {CLUSTER}. You get free test tokens next.</p>
                  <button onClick={() => connectWallet()} className="btn btn-borrow mt-3 w-full !py-3">
                    Connect wallet <ArrowRight className="h-4 w-4" />
                  </button>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="label text-ink/70">Your {sym}</span>
                    <span className="font-mono text-lg font-semibold tabular-nums">
                      {balance == null ? "..." : balance.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                    </span>
                  </div>
                  {hasTokens ? (
                    <button
                      id="faucet-btn"
                      onClick={handleFaucet}
                      disabled={faucetBusy}
                      className="mt-2 font-mono text-[12px] text-ink/70 underline underline-offset-4 hover:text-signal"
                    >
                      {faucetBusy ? "Sending test tokens..." : `Need more? Get test ${sym}`}
                    </button>
                  ) : (
                    <button id="faucet-btn" onClick={handleFaucet} disabled={faucetBusy} className="btn btn-borrow mt-3 w-full !py-3">
                      {faucetBusy ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" /> Sending test tokens...
                        </>
                      ) : (
                        <>
                          Get free test {sym} <ArrowRight className="h-4 w-4" />
                        </>
                      )}
                    </button>
                  )}
                  {faucetNote && (
                    <p className={`mt-3 border-l-4 pl-3 text-[13px] leading-relaxed ${faucetNote.ok ? "border-borrow" : "border-signal"}`} role="status">
                      {faucetNote.text}
                    </p>
                  )}
                </>
              )}
            </div>

            <div>
              <label htmlFor="collateral" className="label mb-2 block text-ink/75">
                Put up ({sym})
              </label>
              <input id="collateral" type="number" inputMode="decimal" min="1" step="100" value={collateralAmount} onChange={(e) => setCollateralAmount(e.target.value)} className="field" />
            </div>

            <div>
              <label htmlFor="requested" className="label mb-2 block text-ink/75">
                Borrow (USDC)
              </label>
              <input id="requested" type="number" inputMode="decimal" min="1" step="10" value={requestedUsdc} onChange={(e) => setRequestedUsdc(e.target.value)} className="field" />
              {decision && offer > 0 && Math.abs(offer - Number(requestedUsdc)) > 0.01 && (
                <button
                  onClick={() => setRequestedUsdc((Math.floor(offer * 100) / 100).toString())}
                  className="mt-2 font-mono text-[12px] underline decoration-signal decoration-2 underline-offset-4 hover:text-signal"
                >
                  The agent offers ${offer.toFixed(2)}. Use that.
                </button>
              )}
            </div>

            {address && (hasTokens || loan) && (
            <button onClick={handleOnChainRequest} disabled={marketPaused || loan?.stage === "approve" || loan?.stage === "request"} className="btn btn-borrow w-full !py-3.5">
              {marketPaused ? (
                `${sym} is paused`
              ) : !address ? (
                "Connect wallet to borrow"
              ) : loan?.stage === "approve" || loan?.stage === "request" ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Confirm in your wallet...
                </>
              ) : (
                <>
                  Deposit and request loan <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
            )}

            {loan && (
              <div ref={loanRef}>
                <LoanTracker loan={loan} />
              </div>
            )}

            <p className="font-mono text-[11px] leading-relaxed text-ink/65">
              Market rules read live from the <span className="text-ink">{sym}</span> market account{" "}
              <span className="text-ink">{shortKey(selectedAccount)}</span> on Solana:{" "}
              {marketAccount && marketAccount.account === selectedAccount
                ? `${marketAccount.status === "paused" ? "paused" : "open"}, loans up to ${activeMarket ? `${(activeMarket.maxLtvBps / 100).toFixed(1)}%` : "?"} of value, $${Math.round(marketAccount.exposureUsdc).toLocaleString("en-US")} lent of a $${marketAccount.exposureCapUsdc > 0 ? Math.round(marketAccount.exposureCapUsdc).toLocaleString("en-US") : "—"} cap.`
                : accountReadError || "reading..."}
            </p>
          </div>

          {/* Right: the agent's answer */}
          <div className="blueprint box relative p-5 sm:p-6 lg:col-span-7">
            <div className="flex flex-wrap items-end justify-between gap-2 border-b border-white/50 pb-4">
              <h3 className="font-display text-3xl uppercase leading-none">The agent&apos;s answer</h3>
              <span className="font-mono text-[11px] text-white/75">colending agent</span>
            </div>

            <div className="mt-5 flex items-end gap-3 sm:gap-4">
              <PixelAgent mood={mood} lens className="h-16 w-auto shrink-0 sm:h-20" />
              <PixelWindow title="colending agent" mood={mood} className="min-w-0 flex-1">
                <span aria-live="polite">{headline}</span>
              </PixelWindow>
            </div>

            {loadingQuote && !decision && (
              <ul className="mt-5 space-y-2 font-mono text-[12px]">
                {THINKING.map((t, i) => (
                  <li key={t} className={`flex items-center gap-2 ${i > thinkStep ? "text-white/35" : "text-white/90"}`}>
                    {i < thinkStep ? <Check className="h-3.5 w-3.5 text-borrow" /> : i === thinkStep ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <span className="h-3.5 w-3.5" />}
                    {t}
                  </li>
                ))}
              </ul>
            )}

            {decision ? (
              <div key={`${decision.action}-${decision.approvedUsdc}`} className={`fade-up ${loadingQuote ? "opacity-60" : ""}`}>
                <p className="mt-5 max-w-[62ch] text-[16px] leading-relaxed text-white">{reasonSentence(decision)}</p>

                <dl className="mt-5 grid gap-px border border-white/60 bg-white/60 sm:grid-cols-2 sm:[&>*:last-child:nth-child(odd)]:col-span-2">
                  <Fact k="Price on the exchanges" v={`${formatUnitPrice(decision.oraclePriceUsd)} per ${decision.collateralSymbol}`} />
                  <Fact k="What it sells for on Jupiter" v={`${formatUnitPrice(decision.exitQuote.effectiveExitPriceUsd)} per ${decision.collateralSymbol}`} />
                  {typeof decision.attackCostUsdc === "number" && (
                    <Fact
                      k="Cost to fake this price"
                      v={`${decision.attackCostDetail?.isLowerBound ? "at least " : ""}$${Math.round(decision.attackCostUsdc).toLocaleString("en-US")}`}
                    />
                  )}
                  {decision.borrowerCredit && (
                    <Fact
                      k="Your credit account"
                      v={`${decision.borrowerCredit.tier}${decision.borrowerCredit.adjustBps !== 0 ? ` (${decision.borrowerCredit.adjustBps > 0 ? "+" : ""}${(decision.borrowerCredit.adjustBps / 100).toFixed(1)}% LTV)` : ""}`}
                      note={decision.borrowerCredit.account}
                    />
                  )}
                </dl>

                {decision.strategy && (
                  <p className="mt-4 font-mono text-[11px] leading-relaxed text-white/75">
                    {decision.strategy.modelUsed.startsWith("rules")
                      ? "Decided by the rulebook (the AI did not answer in time)."
                      : decision.strategy.clampedByGuardrail
                        ? decision.action === "REJECT"
                          ? `The AI (${decision.strategy.modelUsed}) proposed a loan; the rulebook overruled it.`
                          : `The AI (${decision.strategy.modelUsed}) proposed more; the rulebook capped it at $${decision.approvedUsdc.toFixed(2)}.`
                        : `Terms chosen by the AI (${decision.strategy.modelUsed}) inside the rulebook.`}
                  </p>
                )}

                <div className="mt-6 space-y-5">
                  <ValueBar
                    label="Value by the price feed"
                    value={decision.oracleValueUsdc}
                    max={Math.max(decision.oracleValueUsdc, decision.exitQuote.bestExitUsdc)}
                    used={decision.oracleValueUsdc <= decision.exitQuote.bestExitUsdc}
                    note={`${formatUnitPrice(decision.oraclePriceUsd)} per ${decision.collateralSymbol}`}
                  />
                  <ValueBar
                    label="Value if sold on Jupiter now"
                    value={decision.exitQuote.bestExitUsdc}
                    max={Math.max(decision.oracleValueUsdc, decision.exitQuote.bestExitUsdc)}
                    used={decision.exitQuote.bestExitUsdc < decision.oracleValueUsdc}
                    note={`Real mainnet quote: ${decision.exitQuote.routeDescription}`}
                  />
                </div>
              </div>
            ) : (
              !loadingQuote && (
                <div className="mt-6 border border-dashed border-white/60 p-5">
                  <p className="max-w-[60ch] text-sm leading-relaxed text-white/90">
                    {apiError
                      ? "The agent runs on a free server that sleeps when idle. It is waking up; its answer appears here in under a minute."
                      : "Type how much you want to put up and borrow. The agent answers in a few seconds."}
                  </p>
                </div>
              )
            )}
          </div>
        </div>
      </section>

      {/* The attack replay, on its own */}
      <section className="box grid gap-0 bg-paper lg:grid-cols-12">
        <div className="space-y-4 border-b-[1.5px] border-ink p-5 sm:p-6 lg:col-span-5 lg:border-b-0 lg:border-r-[1.5px]">
          <div className="label text-signal">July 2026: $9M lost on Hedera</div>
          <h2 className="font-display text-4xl uppercase leading-none">Watch it stop the Bonzo attack</h2>
          <p className="text-[15px] leading-relaxed text-ink/85">
            An attacker put up about $3 of a thin token, pushed a fake price into the oracle and borrowed millions
            against it. Press the button and the same attack runs for real on Solana {CLUSTER}: a fake price
            goes into the oracle, then someone asks for $500 against 3 ORCA. No wallet needed.
          </p>
          <button id="replay-btn" onClick={handleReplay} disabled={replay?.stage === "starting" || replay?.stage === "waiting"} className="btn btn-borrow w-full !py-3">
            {replay?.stage === "starting" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Pushing the fake price...
              </>
            ) : replay?.stage === "waiting" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Waiting for the agent...
              </>
            ) : (
              "Replay the Bonzo attack"
            )}
          </button>
        </div>
        <div className="p-5 sm:p-6 lg:col-span-7">
          {!replay ? (
            <div className="flex h-full items-center gap-4">
              <PixelAgent mood="idle" className="h-16 w-auto shrink-0" />
              <p className="text-[15px] leading-relaxed text-ink/75">
                A normal lender reads the oracle and pays out $500. Colending checks what 3 ORCA would really
                sell for, a few dollars, refuses, and pauses ORCA for everyone until the prices agree.
              </p>
            </div>
          ) : (
            <ReplayTracker replay={replay} />
          )}
        </div>
      </section>

      <Reveal>
        <MainnetProof />
      </Reveal>
      <Reveal>
        <EnsSection />
      </Reveal>
      <Reveal>
        <UseItSection />
      </Reveal>
      <Reveal>
        <Faq />
      </Reveal>
      <Reveal>
        <ClosingCta />
      </Reveal>
    </div>
  );
}

function StepRow({ state, title, children }: { state: "done" | "active" | "todo" | "bad"; title: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center border-[1.5px] border-ink ${
          state === "done" ? "bg-borrow" : state === "bad" ? "bg-signal text-paper" : state === "active" ? "bg-coin" : "bg-paper"
        }`}
      >
        {state === "done" ? <Check className="h-3.5 w-3.5" /> : state === "active" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : state === "bad" ? "!" : null}
      </span>
      <div className={`min-w-0 ${state === "todo" ? "text-ink/45" : ""}`}>
        <div className="text-[14px] font-semibold leading-snug">{title}</div>
        {children && <div className="mt-1 text-[13px] leading-relaxed text-ink/80">{children}</div>}
      </div>
    </li>
  );
}

function TxLink({ hash, label }: { hash?: string; label: string }) {
  if (!hash) return null;
  return (
    <a className="inline-flex items-center gap-1 font-mono text-[12px] underline underline-offset-4 hover:text-signal" href={explorer("tx", hash)} target="_blank" rel="noreferrer">
      {label} <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function ReasonLink({ tx }: { tx?: string }) {
  if (!tx) return null;
  return (
    <a className="inline-flex items-center gap-1 font-mono text-[12px] underline underline-offset-4 hover:text-signal" href={explorer("tx", tx)} target="_blank" rel="noreferrer">
      the agent&apos;s reason on Solana <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function LoanTracker({ loan }: { loan: LoanTrack }) {
  const order: LoanStage[] = ["request", "approve", "deciding"];
  const idx = order.indexOf(loan.stage);
  const after = (i: number) => (loan.stage === "failed" ? "todo" : idx === -1 || idx > i ? "done" : idx === i ? "active" : "todo");
  return (
    <div className="border-[1.5px] border-ink bg-paperDeep p-4" aria-live="polite">
      <div className="label mb-3 text-ink/70">Your loan{loan.loanId != null ? ` #${loan.loanId}` : ""}</div>
      <ol className="space-y-3">
        <StepRow
          state={loan.stage === "rejected" ? "bad" : after(0)}
          title={`The agent checks the price of your ${loan.collateral} ${loan.symbol} and decides`}
        >
          {loan.stage === "request" && "A few seconds. Its reason goes on Solana in the same transaction as the loan."}
          {loan.stage !== "request" && loan.stage !== "rejected" && loan.approvedUsdc != null && `Approved ${loan.approvedUsdc.toFixed(2)} USDC.`}
        </StepRow>
        <StepRow state={loan.stage === "rejected" ? "todo" : after(1)} title={`Sign: your ${loan.symbol} goes into the program's vault`}>
          {loan.stage === "approve" ? "Confirm the request in your wallet." : null}
        </StepRow>
        <StepRow
          state={loan.stage === "deciding" ? "active" : loan.stage === "approved" ? "done" : "todo"}
          title="Confirmed on Solana, USDC to your wallet"
        >
          {loan.stage === "deciding" && (loan.borrowTx ? <TxLink hash={loan.borrowTx} label="loan" /> : "Sending...")}
          {loan.stage === "approved" && <TxLink hash={loan.borrowTx} label="loan" />}
        </StepRow>
      </ol>
      {loan.stage === "approved" && (
        <div className="mt-4 border-l-4 border-borrow pl-3">
          <div className="font-display text-2xl uppercase leading-tight">${(loan.approvedUsdc ?? 0).toFixed(2)} USDC sent to your wallet</div>
          <p className="mt-1 text-[13px] leading-relaxed">
            The agent now watches this loan around the clock. See it under <a className="underline" href="/positions">Positions</a>, and read <ReasonLink tx={loan.reasonTx} />. The same flow{" "}
            <a className="underline" href="#mainnet">already ran end to end on devnet</a>.
          </p>
        </div>
      )}
      {loan.stage === "rejected" && (
        <div className="mt-4 border-l-4 border-signal pl-3">
          <div className="font-display text-2xl uppercase leading-tight">The agent said no</div>
          <p className="mt-1 text-[13px] leading-relaxed">
            Your collateral never left your wallet. Read <ReasonLink tx={loan.reasonTx} />.
          </p>
        </div>
      )}
      {loan.stage === "failed" && <p className="mt-3 border-l-4 border-signal pl-3 text-[13px]">{loan.message}</p>}
    </div>
  );
}

function ReplayTracker({ replay }: { replay: ReplayTrack }) {
  if (replay.stage === "failed") {
    return <p className="border-l-4 border-signal pl-3 text-[14px] leading-relaxed">The replay didn&apos;t start: {replay.message}</p>;
  }
  const started = replay.stage !== "starting";
  const rsym = replay.market ?? "ORCA";
  return (
    <div aria-live="polite">
      <ol className="space-y-3.5">
        <StepRow state={started ? "done" : "active"} title={`A fake ${rsym} price goes into the ${CLUSTER} oracle`}>
          <TxLink hash={replay.spikeTx} label="oracle write" />
        </StepRow>
        <StepRow state={started ? "done" : "todo"} title={`The attacker asks for $${replay.requestedUsdc ?? 500} against ${replay.collateral ?? 3} ${rsym}`}>
          {started && "Sent to the agent like any borrower's request."}
        </StepRow>
        <StepRow state={replay.stage === "refused" ? "done" : started ? "active" : "todo"} title={`The agent compares it with what ${rsym} really sells for`}>
          {replay.stage === "waiting" && "Checking the exchanges and a real Jupiter quote..."}
        </StepRow>
        <StepRow state={replay.stage === "refused" ? "done" : "todo"} title={`Refused, and ${rsym} paused for everyone`}>
          {replay.stage === "refused" && (
            <>
              No money left the pool. <ReasonLink tx={replay.reasonTx} />.
            </>
          )}
        </StepRow>
      </ol>
      {replay.stage === "refused" && (
        <div className="mt-5 flex items-center gap-3 border-l-4 border-borrow pl-3">
          <PixelAgent mood="stop" className="h-12 w-auto shrink-0" />
          <p className="text-[14px] leading-relaxed">
            A normal lender would have paid out ${replay.requestedUsdc ?? 500}. {rsym} reopens by itself once the prices agree again.
          </p>
        </div>
      )}
    </div>
  );
}

function Fact({ k, v, note }: { k: string; v: string; note?: string }) {
  return (
    <div className="bg-blueprint p-3">
      <dt className="label text-white/70">{k}</dt>
      <dd className="mt-1.5 font-mono text-[15px] font-semibold tabular-nums text-white">{v}</dd>
      {note && <dd className="mt-1 truncate font-mono text-[10px] text-white/60">{note}</dd>}
    </div>
  );
}

function formatUsdValue(v: number): string {
  if (!Number.isFinite(v) || v >= 1e9) return "fake: over $1B";
  return `$${v.toFixed(2)}`;
}

function formatUnitPrice(p: number): string {
  if (!Number.isFinite(p) || p >= 1e9) return "a fake price (over $1B)";
  return `$${p < 1 ? p.toFixed(4) : p.toFixed(2)}`;
}

/** A value drawn as a dimensioned bar. The lower of the two is the one used. */
function ValueBar({ label, value, max, used, note }: { label: string; value: number; max: number; used: boolean; note: string }) {
  const pct = max > 0 && Number.isFinite(max) ? Math.max(4, (value / max) * 100) : 4;
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="label text-white/80">{label}</span>
        <span className="flex items-baseline gap-2">
          {used ? (
            <span className="bg-borrow px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink">Lends on this</span>
          ) : (
            <span className="font-mono text-[10px] uppercase tracking-wider text-[#ff8a85]">Ignored</span>
          )}
          <span className={`font-mono text-2xl font-semibold tabular-nums ${used ? "text-white" : "text-white/60 line-through decoration-[#e5332f] decoration-2"}`}>
            {formatUsdValue(value)}
          </span>
        </span>
      </div>
      <div className="relative mt-2 h-5">
        <div className={`bar-grow relative h-full border ${used ? "border-white bg-white" : "border-white/70 bg-transparent"}`} style={{ width: `${pct}%` }}>
          <span className="absolute -left-px -top-1.5 h-8 w-px bg-white/80" />
          <span className="absolute -right-px -top-1.5 h-8 w-px bg-white/80" />
        </div>
      </div>
      <div className="mt-2.5 break-words font-mono text-[11px] text-white/70">{note}</div>
    </div>
  );
}
