import type { ReactNode } from "react";
import { ArrowRight, ExternalLink } from "lucide-react";
import { Reveal } from "@/lib/motion";

import proofJson from "@/lib/e2e-proof.json";
import { CLUSTER, explorer, PROGRAM_ID, shortKey } from "@/lib/onchain";

const REPO = "https://github.com/pyco404/colending";

/** The last end-to-end run on devnet (scripts/e2e-solana.mts writes it). */
interface E2eProof {
  cluster?: string;
  market?: string;
  faucet?: string;
  borrow?: { signature: string; loanId: number; approvedUsdc: number; requestedUsdc: number; collateral: number; exitValueUsdc: number; reasoning: string };
  defense?: { poolFactor?: number; action: string; decision: string; sales: string[]; collateralSold?: number; forced?: boolean };
  repay?: string;
  credit?: { tier: string; update: string | null };
  replay?: { spike: string; decision?: string; approvedUsdc: number; marketPausedOnChain: boolean | null };
}
const PROOF = proofJson as E2eProof;

function Ext({ href, children, light }: { href: string; children: ReactNode; light?: boolean }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex items-center gap-1 font-mono text-[12px] underline underline-offset-4 ${light ? "decoration-paper/40 hover:text-paper" : "decoration-signal decoration-2 hover:text-signal"}`}
    >
      {children} <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function SectionHead({ kicker, title, children }: { kicker: string; title: string; children?: ReactNode }) {
  return (
    <div className="border-b-[1.5px] border-ink pb-4">
      <div className="label text-signal">{kicker}</div>
      <h2 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">{title}</h2>
      {children && <p className="mt-3 max-w-[70ch] text-[15px] leading-relaxed text-ink/85">{children}</p>}
    </div>
  );
}

const usd = (n: number | undefined) => `${(n ?? 0).toFixed(2)} USDC`;

function proofSteps(p: E2eProof) {
  if (!p.borrow) return [];
  const sym = p.market ?? "SOL";
  const steps: Array<{ what: string; detail: string; href: string; label: string; extra?: { href: string; label: string } }> = [];
  if (p.faucet) steps.push({ what: "A fresh wallet got test tokens", detail: `Free test ${sym} from the faucet, minted on devnet.`, href: explorer("tx", p.faucet), label: "faucet" });
  steps.push({
    what: `It asked for ${usd(p.borrow.requestedUsdc)}`,
    detail: `Against ${p.borrow.collateral} ${sym}. Same code as the app: exchange prices, Pyth, a real Jupiter quote, the AI.`,
    href: explorer("tx", p.borrow.signature),
    label: "loan",
  });
  steps.push({
    what: `The agent said: ${p.borrow.approvedUsdc.toFixed(2)}, not ${p.borrow.requestedUsdc.toFixed(2)}`,
    detail: "It co-signed only the size it approved. Its reason is a memo in the same transaction, right before the loan.",
    href: explorer("tx", p.borrow.signature),
    label: "decision",
  });
  if (p.defense?.sales?.length) {
    steps.push({
      what: "Part of the collateral sold early",
      detail: `In a drill with Jupiter quotes scaled down, the agent chose ${p.defense.action.replace(/_/g, " ").toLowerCase()}${p.defense.forced ? " (forced by the operator)" : ""} and sold ${p.defense.collateralSold ?? ""} ${sym} at the live Jupiter price.`,
      href: explorer("tx", p.defense.sales[0]),
      label: "sale",
      extra: { href: explorer("tx", p.defense.decision), label: "its reason" },
    });
  } else if (p.defense?.action === "HOLD") {
    const cut = p.defense.poolFactor ? `${Math.round((1 - p.defense.poolFactor) * 100)}%` : "";
    steps.push({
      what: "Sell quotes dropped, the agent held",
      detail: `In a drill with Jupiter quotes cut ${cut ? `by ${cut}` : "down"}, the agent chose to hold${p.defense.forced ? " (forced by the operator)" : ""} and sold nothing. It wrote its reason on Solana.`,
      href: explorer("tx", p.defense.decision),
      label: "its reason",
    });
  }
  if (p.repay) steps.push({ what: "Repaid, collateral returned", detail: `The borrower paid back and got ${p.defense?.sales?.length ? "the rest of" : "all of"} the ${sym}${p.credit ? `; its credit is now ${p.credit.tier}` : ""}.`, href: explorer("tx", p.repay), label: "repay", ...(p.credit?.update ? { extra: { href: explorer("tx", p.credit.update), label: "credit update" } } : {}) });
  if (p.replay?.decision) steps.push({ what: "The Bonzo replay was refused", detail: `A fake price on the long-tail market: the agent lent ${usd(p.replay.approvedUsdc)} and paused the market in the same transaction.`, href: explorer("tx", p.replay.decision), label: "refusal", extra: { href: explorer("tx", p.replay.spike), label: "the fake price" } });
  return steps;
}

export function MainnetProof() {
  const steps = proofSteps(PROOF);
  // Shown once the devnet end to end has run (npm run e2e:solana -- --cluster devnet).
  if (!PROOF.borrow || steps.length === 0) return null;
  const highlight = steps.findIndex((s) => s.label === "decision");
  return (
    <section id="mainnet" className="grid scroll-mt-32 gap-8 lg:grid-cols-12 lg:gap-10">
      <div className="lg:col-span-5">
        <div className="lg:sticky lg:top-32">
          <div className="label text-signal">Proven with real transactions</div>
          <h2 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">It already ran on devnet</h2>
          <p className="mt-4 max-w-[48ch] text-[15px] leading-relaxed text-ink/85">
            Devnet is where you try it. To prove the whole path holds, the agent ran one loan end to end on Solana
            devnet, priced with live mainnet quotes. Every step is a real transaction you can open.
          </p>
          <div className="box mt-6 bg-ink p-5 text-paper">
            <div className="label text-paper/65">The borrower asked for</div>
            <div className="mt-1 font-mono text-2xl text-paper/60 line-through decoration-signal decoration-2">{usd(PROOF.borrow.requestedUsdc)}</div>
            <div className="label mt-4 text-paper/65">The agent lent</div>
            <div className="mt-1 font-display text-5xl uppercase leading-none text-coin">{usd(PROOF.borrow.approvedUsdc)}</div>
            <p className="mt-3 text-[13px] leading-relaxed text-paper/75">
              Because the collateral would only sell for ${PROOF.borrow.exitValueUsdc.toFixed(2)} on Jupiter. It wrote that reason on Solana before it acted.
            </p>
          </div>
        </div>
      </div>
      <ol className="relative lg:col-span-7">
        <span className="absolute bottom-3 left-[15px] top-3 w-[1.5px] bg-ink" aria-hidden />
        {steps.map((s, i) => (
          <li key={`${s.label}-${i}`} className="relative pb-7 pl-12 last:pb-0">
            <Reveal delay={i * 70}>
              <span
                className={`absolute left-0 top-0 flex h-8 w-8 items-center justify-center border-[1.5px] border-ink font-mono text-[11px] ${i === highlight ? "bg-coin" : "bg-paper"}`}
              >
                {String(i + 1).padStart(2, "0")}
              </span>
              <div className={i === highlight ? "box bg-ink p-4 text-paper" : ""}>
                <div className="font-display text-2xl uppercase leading-tight">{s.what}</div>
                <p className={`mt-1.5 max-w-[60ch] text-[14px] leading-relaxed ${i === highlight ? "text-paper/85" : "text-ink/80"}`}>{s.detail}</p>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  <Ext href={s.href} light={i === highlight}>
                    {s.label} on Solscan
                  </Ext>
                  {s.extra && (
                    <Ext href={s.extra.href} light={i === highlight}>
                      {s.extra.label}
                    </Ext>
                  )}
                </div>
              </div>
            </Reveal>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ACCOUNTS = [
  {
    name: "Agent key",
    job: "Who the agent is",
    body: "One public key signs every loan action. The program's config account names it, and /agent carries its API, web and paid endpoints. Another agent needs only this key to find and check it.",
  },
  {
    name: "Policy account",
    job: "The rulebook it cannot edit",
    body: "Its limits live in their own program account, where the agent's key has no permission at all. Change a number and the agent's behaviour changes within a minute, no redeploy.",
  },
  {
    name: "Borrower credit accounts",
    job: "Credit records",
    body: "Each borrower gets an account derived from their wallet, which the agent writes after every loan and nobody can move. Repay and your next loan gets more room. Get liquidated and it gets less.",
  },
  {
    name: "SOL · jitoSOL · JUP · ORCA markets",
    job: "Market status, in public",
    body: "Each market account holds its limits, exposure and whether it is paused. The program itself refuses new loans while the agent has a market paused.",
  },
];

export function EnsSection() {
  return (
    <section className="space-y-6">
      <SectionHead kicker="Program accounts, doing real work" title="Run by accounts, not by a server">
        Colending keeps who it is, what it may do and who it trusts in its program&apos;s accounts on Solana. The agent
        can only write the exact fields its job needs, and nothing on the rulebook.
      </SectionHead>
      <div className="grid gap-px border-[1.5px] border-ink bg-ink sm:grid-cols-2">
        {ACCOUNTS.map((n) => (
          <div key={n.name} className="bg-paper p-5">
            <div className="label text-ink/65">{n.job}</div>
            <div className="mt-2 break-all font-mono text-lg font-semibold">{n.name}</div>
            <p className="mt-2 text-[14px] leading-relaxed text-ink/85">{n.body}</p>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <a href="/agent" className="btn">
          See the agent and its rulebook <ArrowRight className="h-4 w-4" />
        </a>
        <Ext href={explorer("account", PROGRAM_ID.toBase58())}>The program on Solscan ({shortKey(PROGRAM_ID.toBase58())})</Ext>
      </div>
    </section>
  );
}

const WAYS = [
  { tag: "Free", title: "Ask over HTTP", body: "POST an amount, get the real exit value, the cost to fake the price and a yes, a smaller yes or a no.", proof: null },
  { tag: "0.0025 to 0.005 USDC", title: "Pay per answer with x402", body: "Your agent pays a tiny USDC fee on Solana per answer and gets it back in the same call. No account, no key.", proof: null },
  { tag: "On chain", title: "Read its decisions", body: "Every action carries its reason as an SPL Memo in the same transaction. Read them from any Solana RPC, no API needed.", proof: PROOF.borrow ? { href: explorer("tx", PROOF.borrow.signature), label: "a decision" } : null },
  { tag: "By key", title: "Find it by its key", body: "GET /agent and you get the agent's public key, the program it signs for and every endpoint. The program names the same key.", proof: { href: explorer("account", PROGRAM_ID.toBase58()), label: "the program" } },
];

export function UseItSection() {
  return (
    <section className="box bg-ink text-paper">
      <div className="border-b-[1.5px] border-paper/40 p-5 sm:p-6">
        <div className="label text-coin">For builders</div>
        <h2 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">Plug it into your own agent</h2>
        <p className="mt-3 max-w-[70ch] text-[15px] leading-relaxed text-paper/85">
          A lending desk, a treasury bot or a vault can ask Colending before it trusts a price. Four ways in, all live today.
        </p>
      </div>
      <div className="grid gap-px bg-paper/30 sm:grid-cols-2 lg:grid-cols-4">
        {WAYS.map((w) => (
          <div key={w.title} className="bg-ink p-5">
            <div className="font-mono text-[11px] text-coin">{w.tag}</div>
            <div className="mt-2 font-display text-2xl uppercase leading-tight">{w.title}</div>
            <p className="mt-2 text-[14px] leading-relaxed text-paper/80">{w.body}</p>
            {w.proof && (
              <div className="mt-3">
                <Ext href={w.proof.href} light>
                  See {w.proof.label}
                </Ext>
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t-[1.5px] border-paper/40 p-5 sm:p-6">
        <a href="/developers" className="btn btn-borrow">
          Copy the code <ArrowRight className="h-4 w-4" />
        </a>
        <Ext href={`${REPO}#run-it`} light>
          Run your own Colending
        </Ext>
        <Ext href={REPO} light>
          Source on GitHub
        </Ext>
      </div>
    </section>
  );
}

const FAQ = [
  { q: "Is this real money?", a: `The app runs on Solana ${CLUSTER} with free test tokens, so you can try every step without risk. Prices and sell quotes are live from mainnet, so the numbers are real.` },
  { q: "What does the AI actually decide?", a: "When lending, it sets the terms and can only make a loan smaller or safer. When a loan gets close to liquidation, it reads whether the drop is real or manufactured and chooses to hold, sell a little early, or sell in chunks. Fixed rules check every choice." },
  { q: "What if the AI is wrong or offline?", a: "The rulebook caps everything it proposes, and if the model does not answer, the safe default applies: lend only what the rules allow, and never sell into a crash the exchanges do not confirm." },
  { q: "Can the agent change its own limits?", a: "No. Its rulebook lives in the program's policy account, where the agent's key has no permission. Only the policy authority can change it, in a public transaction." },
  { q: "Why would an attacker not just fake every price at once?", a: "Colending measures live what that would cost, across the Jupiter routes and the exchange order books, and keeps total lending in each market under half of it. Faking the price costs more than the loan is worth." },
];

export function Faq() {
  return (
    <section className="space-y-6">
      <SectionHead kicker="Questions" title="Fair questions" />
      <div className="divide-y-[1.5px] divide-ink border-[1.5px] border-ink bg-paper">
        {FAQ.map((f) => (
          <details key={f.q} className="group p-5">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-display text-xl uppercase leading-tight [&::-webkit-details-marker]:hidden">
              {f.q}
              <span className="font-mono text-lg transition-transform duration-200 group-open:rotate-45">+</span>
            </summary>
            <p className="mt-3 max-w-[75ch] text-[15px] leading-relaxed text-ink/85">{f.a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function ClosingCta() {
  return (
    <section className="box overflow-hidden bg-signal text-paper">
      <div className="hazard h-3 w-full text-ink" aria-hidden />
      <div className="flex flex-wrap items-center justify-between gap-6 p-6 sm:p-8">
        <div>
          <h2 className="font-display text-4xl uppercase leading-none sm:text-5xl">Try to fool it.</h2>
          <p className="mt-3 max-w-[55ch] text-[15px] leading-relaxed">
            Six attacks and market events, run on today&apos;s live market with the agent&apos;s real code, next to what a normal lender would do.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <a href="/lab" className="btn bg-paper text-ink">
            Open the Lab <ArrowRight className="h-4 w-4" />
          </a>
          <a href="#borrow" className="btn bg-ink text-paper">
            Borrow on devnet
          </a>
        </div>
      </div>
    </section>
  );
}
