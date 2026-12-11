"use client";

import { useEffect, useState } from "react";
import { fetchMarkets, fetchScenarios, MarketWithAccount, runScenario, ScenarioInfo, ScenarioResult } from "@/lib/api";
import { explorer, shortKey } from "@/lib/onchain";
import { Notice, PageHeader } from "@/components/ui";
import { PixelAgent, PixelWindow, type AgentMood } from "@/components/art/PixelAgent";


function moodFor(action: string): AgentMood {
  if (/REFUSE|PAUSE/.test(action)) return "stop";
  if (/HOLD|LIQUIDATE|SELL|asked/.test(action)) return "warn";
  return "ok";
}

function money(n?: number) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "n/a";
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

export default function LabPage() {
  const [scenarios, setScenarios] = useState<ScenarioInfo[]>([]);
  const [markets, setMarkets] = useState<MarketWithAccount[]>([]);
  const [results, setResults] = useState<Record<string, ScenarioResult>>({});
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchScenarios()
      .then((r) => setScenarios(r.scenarios))
      .catch((e) => setError(e instanceof Error ? e.message : "The agent is waking up. Try again in a few seconds."));
    fetchMarkets()
      .then((r) => setMarkets(r.markets))
      .catch(() => undefined);
  }, []);

  async function run(kind: string) {
    setRunning(kind);
    setError(null);
    try {
      const r = await runScenario(kind);
      setResults((prev) => ({ ...prev, [kind]: r.result }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The scenario couldn't run. Try again in a few seconds.");
    } finally {
      setRunning(null);
    }
  }

  return (
    <div className="space-y-10">
      <PageHeader code="CL—05" meta="Scenario lab" title="Can it be" outline="fooled?">
        Every lender reads a price as a fact. Colending treats a price move as a claim and checks it
        against the exchanges, the Jupiter routes and what it would cost to fake. Each scenario below
        takes today&apos;s live market, changes one thing, and runs the agent&apos;s real decision code
        and its AI. No money moves and no loan is opened; each run is written to the agent's public log on Solana.
      </PageHeader>

      {error && (
        <Notice tone="stop" title="Not available right now">
          {error}
        </Notice>
      )}

      <section className="space-y-4">
        <h2 className="font-display text-3xl uppercase leading-none">What it costs to fake each price</h2>
        <p className="max-w-[68ch] text-[15px] leading-relaxed text-ink/85">
          To steal with inflated collateral, an attacker has to push the exchange order books the oracle
          reads AND the Jupiter routes, far enough that a loan is worth more than the collateral.
          Colending measures that cost live and keeps total lending in each market below half of it.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          {(markets.length ? markets : [{ key: "sol" }, { key: "jitosol" }, { key: "jup" }, { key: "orca" }]).map((m) => {
            const mk = m as MarketWithAccount;
            return (
              <div key={mk.key} className="box px-4 py-4">
                <div className="label text-ink/65">{(mk.symbol || mk.key).toUpperCase()}</div>
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums">
                  {mk.attackCostUsd ? `${mk.attackCostIsLowerBound ? "at least " : ""}${money(mk.attackCostUsd)}` : "measuring..."}
                </div>
                <div className="mt-1 font-mono text-[11px] text-ink/65">
                  {mk.attackCostUsd
                    ? mk.attackCostUsd < 50_000
                      ? `Cheap to fake. Total lending kept under ${money(mk.attackCostUsd / 2)}.`
                      : "Too deep to fake profitably."
                    : "live from Jupiter and exchange books"}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-6">
        <h2 className="font-display text-3xl uppercase leading-none">Six ways to fool a lender</h2>
        {scenarios.length === 0 && !error && (
          <p className="font-mono text-sm text-ink/70">Loading scenarios...</p>
        )}
        {scenarios.map((s, i) => {
          const r = results[s.kind];
          return (
            <article key={s.kind} id={`sc-${s.kind}`} className="box relative scroll-mt-24 space-y-4 p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="label text-ink/65">Scenario {i + 1}</div>
                  <h3 className="mt-1 font-display text-2xl uppercase leading-tight">{s.title}</h3>
                  <p className="mt-2 max-w-[70ch] text-[15px] leading-relaxed text-ink/85">{s.story}</p>
                </div>
                <button
                  id={`run-${s.kind}`}
                  onClick={() => run(s.kind)}
                  disabled={running !== null}
                  className="btn btn-borrow shrink-0 !py-2.5"
                >
                  {running === s.kind ? "Agent is thinking..." : r ? "Run again" : "Run it"}
                </button>
              </div>

              {r && (
                <div className="fade-up space-y-4">
                  <ul className="space-y-1.5 font-mono text-[12px] leading-relaxed text-ink/80">
                    {r.evidence.map((e) => (
                      <li key={e}>· {e}</li>
                    ))}
                  </ul>
                  <div className="grid gap-3 lg:grid-cols-2">
                    <div className="box bg-paper px-4 py-4">
                      <div className="label text-ink/65">A naive lender</div>
                      <div className="mt-2 font-display text-xl uppercase leading-tight">{r.naive.action}</div>
                      <p className="mt-2 text-[14px] leading-relaxed text-ink/80">{r.naive.outcome}</p>
                    </div>
                    <div className="box bg-ink px-4 py-4 text-paper">
                      <div className="label text-paper/70">Colending</div>
                      <div className="mt-2 flex items-end gap-3">
                        <PixelAgent mood={moodFor(r.koRema.action)} className="h-12 w-auto shrink-0" />
                        <div className="font-display text-xl uppercase leading-tight">{r.koRema.action}</div>
                      </div>
                      {r.koRema.verdict && (
                        <p className="mt-3 font-mono text-[12px] uppercase tracking-wide text-paper/80">
                          Its read of the move: {r.koRema.verdict.replace(/_/g, " ").toLowerCase()}
                        </p>
                      )}
                      <p className="mt-2 text-[14px] leading-relaxed text-paper/90">{r.koRema.reasoning}</p>
                      {r.koRema.guardrailNote && (
                        <p className="mt-2 font-mono text-[11px] text-paper/70">Rulebook: {r.koRema.guardrailNote}</p>
                      )}
                      <p className="mt-2 font-mono text-[11px] text-paper/60">
                        {r.koRema.model.startsWith("rules")
                          ? "Decided by the rulebook (the AI did not answer in time)"
                          : r.koRema.decidedBy === "rule_overruled"
                          ? `The rulebook overruled the AI (${r.koRema.model})`
                          : r.koRema.decidedBy === "rule_agreed"
                            ? `Required by the rulebook; the AI (${r.koRema.model}) agreed`
                            : `Chosen by the AI (${r.koRema.model}) inside the rulebook`}
                        {r.decisionSignature && (
                          <>
                            {" "}·{" "}
                            <a
                              className="underline"
                              href={explorer("tx", r.decisionSignature)}
                              target="_blank"
                              rel="noreferrer"
                            >
                              logged on Solana ({shortKey(r.decisionSignature)})
                            </a>
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </section>

      <PixelWindow title="Simulated, on purpose" mood="idle" className="max-w-[760px]">
        These runs change prices in memory only, so you can see every case on demand. The real attack
        replay on the Borrow page does the Bonzo attack on Solana devnet with real transactions.
      </PixelWindow>
    </div>
  );
}
