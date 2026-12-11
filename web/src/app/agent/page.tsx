"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { ExternalLink, Lock, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { AgentCard, fetchAgentCard } from "@/lib/api";
import {
  BorrowerCreditView,
  CLUSTER_LABEL,
  explorer,
  formatUpdatedAt,
  isPublicKey,
  POLICY_ROWS,
  PolicyView,
  readBorrowerCredit,
  readConfigAccount,
  readPolicyAccount,
  shortKey,
} from "@/lib/onchain";
import { DataBox, Notice, PageHeader } from "@/components/ui";
import { PixelAgent } from "@/components/art/PixelAgent";

interface AgentView {
  card: AgentCard | null;
  /** The agent key the program's Config account names, read from chain. */
  onChainAgent: string | null;
  configAccount: string | null;
}

/** A wallet that has borrowed and repaid on this deployment (optional, from the env). */
const DEMO_BORROWER = process.env.NEXT_PUBLIC_DEMO_BORROWER || "";

const TIER_COPY: Record<string, { label: string; tone: string; note: string }> = {
  strong: { label: "Strong", tone: "chip-ok", note: "Three or more loans repaid, none liquidated. Gets 3% more loan to value." },
  good: { label: "Good", tone: "chip-ok", note: "At least one loan repaid. Gets 1.5% more loan to value." },
  new: { label: "New", tone: "chip-warn", note: "No repaid loans yet. Standard terms." },
  impaired: { label: "Impaired", tone: "chip-stop", note: "A liquidation in the last three loans. Gets 15% less loan to value." },
};

export default function AgentPage() {
  const [agent, setAgent] = useState<AgentView | null>(null);
  const [policy, setPolicy] = useState<PolicyView | null>(null);
  const [agentFailed, setAgentFailed] = useState(false);
  const [policyFailed, setPolicyFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setAgentFailed(false);
    setPolicyFailed(false);
    const [card, config, pol] = await Promise.allSettled([fetchAgentCard(), readConfigAccount(), readPolicyAccount()]);

    if (card.status === "fulfilled" || config.status === "fulfilled") {
      setAgent({
        card: card.status === "fulfilled" ? card.value : null,
        onChainAgent: config.status === "fulfilled" ? config.value.agent : null,
        configAccount: config.status === "fulfilled" ? config.value.account : null,
      });
    } else {
      setAgentFailed(true);
    }

    if (pol.status === "fulfilled") {
      setPolicy(pol.value);
    } else {
      setPolicyFailed(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const agentKey = agent?.card?.agent || agent?.onChainAgent || null;
  const confirmed = Boolean(agent?.card?.agent && agent.onChainAgent && agent.card.agent === agent.onChainAgent);
  const webUrl = typeof window !== "undefined" ? window.location.origin : undefined;
  const apiUrl = agent?.card?.endpoints?.quote?.replace(/\/api\/quote$/, "/agent");

  return (
    <div className="space-y-8">
      <PageHeader
        code="CL—06"
        meta={`Read from ${CLUSTER_LABEL}`}
        title="The agent and"
        outline="its rulebook"
        action={
          <button onClick={load} className="btn btn-ghost shrink-0 !px-3 !py-2">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        }
      >
        The rulebook and every credit record on this page are read in your browser from Solana, from
        the program&apos;s own accounts. The agent publishes who it is and how it is doing. Its limits
        live in a separate account that its own key cannot change.
      </PageHeader>

      {/* The agent: a public key */}
      <section className="box fade-up bg-ink text-paper">
        <div className="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
          <div className="flex min-w-0 items-center gap-4">
            <PixelAgent mood="ok" className="h-16 w-auto shrink-0" />
            <div className="min-w-0">
              <h2 className="break-all font-display text-2xl uppercase leading-none sm:text-4xl">
                {agentKey ? shortKey(agentKey, 6) : "The agent"}
              </h2>
              <p className="mt-2.5 break-all font-mono text-xs text-paper/75">
                {agentKey ? `Public key ${agentKey}` : loading ? "Reading..." : ""}
              </p>
            </div>
          </div>
          <span className="chip border-paper text-paper">
            <Lock className="h-3 w-3" /> Agent key: approve, pause, sell only
          </span>
        </div>

        {agentFailed ? (
          <p className="border-t-[1.5px] border-paper/40 p-5 font-mono text-xs leading-relaxed text-paper/75 sm:px-6">
            We could not reach the agent or Solana just now. Try Refresh in a moment.
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-px border-t-[1.5px] border-paper/40 bg-paper/40 sm:grid-cols-4">
              <Cell k="Loans underwritten" v={agent?.card ? agent.card.loansUnderwritten || "0" : "..."} />
              <Cell k="Attacks refused" v={agent?.card ? agent.card.attacksBlocked || "0" : "..."} />
              <Cell k="Bad debt" v={agent?.card ? `$${agent.card.badDebtUsdc || "0.00"}` : "..."} />
              <Cell k="Solana account" v={agentKey ?? (loading ? "..." : "Not published")} />
            </dl>
            <p className="border-t-[1.5px] border-paper/40 bg-ink px-5 py-3 font-mono text-[11px] text-paper/65 sm:px-6">
              Last written by the agent: {formatUpdatedAt(agent?.card?.updatedAt)}. Refused attacks
              include the Bonzo replays anyone can start from the Borrow page.
            </p>
            <div className="grid gap-px border-t-[1.5px] border-paper/40 bg-paper/40 md:grid-cols-2">
              <div className="bg-ink p-5 sm:p-6">
                <div className="label text-paper/65">Endpoints</div>
                <ul className="mt-3 space-y-2 font-mono text-xs">
                  {webUrl && <EndpointLink label="Web" href={webUrl} />}
                  {apiUrl && <EndpointLink label="API" href={apiUrl} />}
                  {agent?.card?.endpoints?.x402 && <EndpointLink label="x402 (paid)" href={agent.card.endpoints.x402} />}
                  {!webUrl && !apiUrl && <li className="text-paper/70">{loading ? "Reading..." : "No endpoints published."}</li>}
                </ul>
                <div className="label mt-6 text-paper/65">On-chain identity</div>
                <ul className="mt-3 space-y-2 font-mono text-xs">
                  {agentKey && (
                    <li className="flex flex-wrap items-center gap-2">
                      <a href={explorer("account", agentKey)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 underline decoration-paper/40 underline-offset-4 hover:text-signal">
                        Agent {shortKey(agentKey)} on Solscan <ExternalLink className="h-3 w-3" />
                      </a>
                      {confirmed ? (
                        <span className="inline-flex items-center gap-1 text-paper/80">
                          <ShieldCheck className="h-3.5 w-3.5" /> confirmed by the program
                        </span>
                      ) : null}
                    </li>
                  )}
                  {agent?.configAccount && (
                    <li className="flex flex-wrap items-center gap-2">
                      <a href={explorer("account", agent.configAccount)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 underline decoration-paper/40 underline-offset-4 hover:text-signal">
                        Program config {shortKey(agent.configAccount)} <ExternalLink className="h-3 w-3" />
                      </a>
                    </li>
                  )}
                </ul>
                <p className="mt-3 font-mono text-[11px] leading-relaxed text-paper/60">
                  The program&apos;s config account names the one key allowed to approve loans, so anyone
                  can check the agent&apos;s key both ways.
                </p>
              </div>
              <div className="bg-ink p-5 sm:p-6">
                <div className="label text-paper/65">What the agent says it does (/agent)</div>
                <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-paper/90">
                  {agent?.card ? `${agent.card.description}\n\n${agent.card.decisionLog}\n\nDecisions by: ${agent.card.strategyModel}` : loading ? "Reading..." : "Not published."}
                </pre>
              </div>
            </div>
          </>
        )}
      </section>

      {/* The Policy account */}
      <section className="box fade-up bg-paper">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b-[1.5px] border-ink p-5 sm:p-6">
          <div className="min-w-0">
            <div className="label text-ink/65">The rulebook</div>
            <h2 className="mt-2 break-all font-display text-2xl uppercase leading-none sm:text-4xl">
              {policy ? shortKey(policy.account, 6) : "Policy account"}
            </h2>
          </div>
          <span className="chip chip-ok">
            <Lock className="h-3 w-3" /> Agent cannot edit
          </span>
        </div>
        <p className="border-b-[1.5px] border-ink px-5 py-4 text-[15px] leading-relaxed text-ink/85 sm:px-6">
          The agent reads these limits before every decision. They live in their own program account,
          and the agent&apos;s key has no permission on it. Only the policy authority can change a
          number, and every change is a public transaction.
        </p>
        {policyFailed ? (
          <p className="p-5 font-mono text-xs sm:px-6">
            {loading ? "Reading..." : "We could not read the rulebook just now. Try Refresh in a moment."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse font-mono text-xs">
              <thead>
                <tr className="border-b-[1.5px] border-ink text-left">
                  <th className="label px-5 py-3 font-normal text-ink/65 sm:px-6">Rule</th>
                  <th className="label px-3 py-3 text-right font-normal text-ink/65">Value</th>
                  <th className="label hidden px-5 py-3 font-normal text-ink/65 md:table-cell sm:px-6">Field</th>
                </tr>
              </thead>
              <tbody>
                {POLICY_ROWS.map((row) => (
                  <tr key={row.key} className="border-b border-ink/20 last:border-b-0">
                    <td className="px-5 py-3 font-sans text-[14px] leading-snug sm:px-6">{row.label}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-right text-sm font-semibold tabular-nums">
                      {policy ? row.format(policy.values[row.key]) || "Not read, tap Refresh" : "..."}
                    </td>
                    <td className="hidden px-5 py-3 text-ink/60 md:table-cell sm:px-6">{row.key}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {policy?.authority && (
              <p className="border-t-[1.5px] border-ink px-5 py-3 font-mono text-[11px] text-ink/65 sm:px-6">
                Authority{" "}
                <a
                  href={explorer("account", policy.authority)}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-4 hover:text-signal"
                >
                  {policy.authority}
                </a>
              </p>
            )}
          </div>
        )}
      </section>

      <BorrowerLookup />
    </div>
  );
}

function BorrowerLookup() {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BorrowerCreditView | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setResult(null);
    setMessage(null);
    const value = input.trim();
    if (!isPublicKey(value)) {
      setMessage("That does not look like a wallet address. It should be a Solana public key (32 to 44 characters).");
      return;
    }
    setBusy(true);
    try {
      setResult(await readBorrowerCredit(value));
    } catch {
      setMessage("We could not reach Solana just now. Please try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const tier = result?.tier || "new";
  const tierCopy = TIER_COPY[tier] ?? TIER_COPY.new;

  return (
    <section className="box fade-up bg-paper">
      <div className="border-b-[1.5px] border-ink p-5 sm:p-6">
        <div className="label text-ink/65">Credit accounts</div>
        <h2 className="mt-2 font-display text-2xl uppercase leading-none sm:text-4xl">Look up a borrower</h2>
        <p className="mt-3 max-w-[62ch] text-[15px] leading-relaxed text-ink/85">
          Every borrower gets a credit account derived from their own wallet, which cannot be moved to
          another wallet. It opens with the first loan, and the agent writes the result of each loan to
          it. Borrowers who repay get better terms next time.
        </p>
        <form onSubmit={onSubmit} className="mt-5 flex flex-col gap-3 sm:flex-row">
          <label htmlFor="borrower" className="sr-only">
            Wallet address
          </label>
          <input
            id="borrower"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Solana wallet address"
            spellCheck={false}
            autoComplete="off"
            className="field min-w-0 flex-1 font-mono"
          />
          <button type="submit" disabled={busy} className="btn shrink-0">
            <Search className="h-3.5 w-3.5" />
            {busy ? "Looking up" : "Look up"}
          </button>
        </form>
        <button
          type="button"
          onClick={() => setInput(DEMO_BORROWER)}
          hidden={!DEMO_BORROWER}
          className="mt-2 font-mono text-[11px] text-ink/60 underline underline-offset-4 hover:text-signal"
        >
          Try the demo borrower
        </button>
      </div>

      {message && (
        <div className="p-5 sm:p-6">
          <Notice tone="warn">{message}</Notice>
        </div>
      )}

      {result && !result.exists && (
        <div className="p-5 sm:p-6">
          <Notice tone="warn" title={result.account}>
            This wallet has no credit account yet. It gets one with its first loan.
          </Notice>
        </div>
      )}

      {result && result.exists && (
        <div className="space-y-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="break-all font-display text-xl uppercase leading-none sm:text-2xl">{shortKey(result.account, 6)}</div>
              <div className="mt-1.5 break-all font-mono text-[11px] text-ink/65">
                Bound to{" "}
                <a href={explorer("account", result.wallet)} target="_blank" rel="noreferrer" className="underline underline-offset-4 hover:text-signal">
                  {result.wallet}
                </a>
              </div>
            </div>
            <span className={`chip ${tierCopy.tone}`}>{tierCopy.label}</span>
          </div>
          <p className="text-[14px] leading-relaxed text-ink/80">{tierCopy.note}</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <DataBox label="Loans repaid" value={String(result.loansRepaid)} invert />
            <DataBox label="Liquidated" value={String(result.loansLiquidated)} />
            <DataBox label="Last loan" value={formatLastLoan(result.lastLoanId, result.recent)} />
            <DataBox label="Updated" value={formatDate(result.updatedAt)} />
          </div>
        </div>
      )}
    </section>
  );
}

function formatLastLoan(id: number, recent: string): string {
  if (!id) return "None";
  const outcome = recent[0] === "R" ? "repaid" : recent[0] === "L" ? "liquidated" : "";
  return outcome ? `#${id} ${outcome}` : `#${id}`;
}

function formatDate(v: string | undefined): string {
  if (!v) return "Never";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString();
}

function Cell({ k, v }: { k: string; v: string }) {
  return (
    <div className="min-w-0 bg-ink p-4">
      <dt className="label text-paper/65">{k}</dt>
      <dd className="mt-2 truncate font-mono text-sm font-semibold" title={v}>
        {v}
      </dd>
    </div>
  );
}

function EndpointLink({ label, href }: { label: string; href: string }) {
  return (
    <li className="flex flex-wrap items-center gap-2">
      <span className="w-10 text-paper/65">{label}</span>
      <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 break-all underline decoration-paper/40 underline-offset-4 hover:text-signal">
        {href} <ExternalLink className="h-3 w-3 shrink-0" />
      </a>
    </li>
  );
}
