"use client";

import { useCallback, useEffect, useState } from "react";
import { Lock, RefreshCw } from "lucide-react";
import { AgentCard, fetchAgentCard, fetchMarkets, MarketWithAccount } from "@/lib/api";
import { CLUSTER_LABEL, formatUpdatedAt, MarketAccountView, readMarketAccount, shortKey } from "@/lib/onchain";
import { Notice, PageHeader } from "@/components/ui";
import { PixelAgent, PixelWindow } from "@/components/art/PixelAgent";

export default function MarketsPage() {
  const [markets, setMarkets] = useState<MarketWithAccount[]>([]);
  const [agentIdentity, setAgentIdentity] = useState<AgentCard | null>(null);
  const [directAccountMap, setDirectAccountMap] = useState<Record<string, MarketAccountView>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [marketRes, agentRec] = await Promise.allSettled([fetchMarkets(), fetchAgentCard()]);

      if (marketRes.status === "fulfilled") {
        setMarkets(marketRes.value.markets);
      } else {
        setError(String(marketRes.reason));
      }

      if (agentRec.status === "fulfilled") {
        setAgentIdentity(agentRec.value);
      }

      // Each market's PDA, read from Solana in the browser.
      const list = marketRes.status === "fulfilled" ? marketRes.value.markets : [];
      const reads = await Promise.allSettled(list.filter((m) => m.account).map((m) => readMarketAccount(m.account).then((v) => [m.key, v] as const)));
      const nextMap: Record<string, MarketAccountView> = {};
      for (const r of reads) if (r.status === "fulfilled") nextMap[r.value[0]] = r.value[1];
      setDirectAccountMap(nextMap);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-8">
      <PageHeader
        code="CL—04"
        meta={`Read from ${CLUSTER_LABEL}`}
        title="Markets and"
        outline="agent identity"
        action={
          <button onClick={load} className="btn btn-ghost shrink-0 !px-3 !py-2">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        }
      >
        Read straight from Solana (each market&apos;s <span className="font-mono text-[13px]">Market</span>{" "}
        account, a <span className="font-mono text-[13px]">PDA</span> of the Colending program). The agent
        writes each market&apos;s status and exposure cap itself; the rulebook is out of its reach.
      </PageHeader>

      {/* Agent identity card (its public key) */}
      <section className="box fade-up bg-ink text-paper">
        <div className="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
          <div className="flex min-w-0 items-center gap-4">
            <PixelAgent mood="ok" className="h-16 w-auto shrink-0" />
            <div className="min-w-0">
              <h2 className="break-all font-display text-2xl uppercase leading-none sm:text-4xl">
                {agentIdentity ? shortKey(agentIdentity.agent, 6) : "agent"}
              </h2>
              <p className="label mt-2.5 leading-relaxed text-paper/70">
                Agent identity and on-chain track record
              </p>
            </div>
          </div>
          <span className="chip border-paper text-paper">
            <Lock className="h-3 w-3" /> Agent key: status and caps only
          </span>
        </div>

        {agentIdentity ? (
          <dl className="grid grid-cols-2 gap-px border-t-[1.5px] border-paper/40 bg-paper/40 sm:grid-cols-3 lg:grid-cols-6">
            <IdentityCell k="agent" v={agentIdentity.agent || "—"} />
            <IdentityCell k="program" v={agentIdentity.programId || "—"} />
            <IdentityCell k="loansUnderwritten" v={agentIdentity.loansUnderwritten || "0"} />
            <IdentityCell k="attacksBlocked" v={agentIdentity.attacksBlocked || "0"} />
            <IdentityCell k="badDebtUsdc" v={`$${agentIdentity.badDebtUsdc || "0.00"}`} />
            <IdentityCell k="strategyModel" v={agentIdentity.strategyModel || "—"} />
          </dl>
        ) : null}
        {agentIdentity ? (
          <p className="border-t-[1.5px] border-paper/40 px-5 py-3 font-mono text-[11px] text-paper/65 sm:px-6">
            updatedAt: {formatUpdatedAt(agentIdentity.updatedAt)}
          </p>
        ) : (
          <p className="border-t-[1.5px] border-paper/40 p-5 font-mono text-xs leading-relaxed text-paper/75 sm:px-6">
            {loading
              ? "Reading the agent's identity..."
              : "The agent's identity could not be read. Check that the agent is online and the RPC is reachable."}
          </p>
        )}
      </section>

      {error && (
        <Notice tone="warn" title="Agent not reachable">
          Live Jupiter depth comes from the Colending agent. Details: {error}
        </Notice>
      )}

      {markets.length === 0 ? (
        <div className="blueprint box fade-up flex flex-col items-center gap-5 px-5 py-12 text-center sm:flex-row sm:justify-center sm:text-left">
          <PixelAgent lens mood="idle" className="h-20 w-auto shrink-0" />
          <PixelWindow title="Jupiter + order books" className="max-w-md">
            {loading
              ? "Reading market accounts and live depth..."
              : "No market depth yet. It appears when the agent is online."}
          </PixelWindow>
        </div>
      ) : (
        <div className="grid gap-6 md:grid-cols-3">
          {markets.map((m, i) => {
            const acct = directAccountMap[m.key] || m.onChain;
            const status: string = acct?.status || m.status;
            return (
              <article
                key={m.key}
                className="box fade-up flex flex-col bg-paper"
                style={{ ["--d" as string]: `${i * 90}ms` }}
              >
                <div className="flex items-start justify-between gap-3 border-b-[1.5px] border-ink p-4">
                  <div className="min-w-0">
                    <h3 className="font-display text-4xl uppercase leading-none">{m.symbol}</h3>
                    <div className="mt-2 break-all font-mono text-[11px] text-ink/70">
                      {m.account}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-ink/70">Priced as mainnet {shortKey(m.mainnetMint)} · test mint {shortKey(m.mint)}</div>
                  </div>
                  <span
                    className={`chip ${
                      status === "paused"
                        ? "chip-stop"
                        : status === "tightened"
                          ? "chip-warn"
                          : "chip-ok"
                    }`}
                  >
                    {status}
                  </span>
                </div>

                <div className="flex-1 p-4">
                  <div className="label mb-3 text-ink/65">Market account (PDA)</div>
                  <dl className="font-mono text-xs">
                    <RecordRow k="haircut" v={`${(m.haircutBps / 100).toFixed(2)}%`} />
                    <RecordRow k="maxLTV" v={`${(m.maxLtvBps / 100).toFixed(1)}%`} />
                    <RecordRow
                      k="capacity"
                      v={`$${Math.round(m.liquidationCapacityUsdc).toLocaleString()}`}
                    />
                    <RecordRow
                      k="exposure"
                      v={acct ? `$${Math.round(acct.exposureUsdc).toLocaleString()} / ${acct.exposureCapUsdc > 0 ? `$${Math.round(acct.exposureCapUsdc).toLocaleString()}` : "no cap yet"}` : "unset"}
                    />
                    <RecordRow k="loansOpened" v={acct ? String(acct.loansOpened) : "unset"} />
                    <RecordRow k="updatedAt" v={formatUpdatedAt(directAccountMap[m.key]?.updatedAt || m.onChain?.statusChangedAt)} />
                  </dl>
                </div>

                <div className="blueprint grid grid-cols-2 border-t-[1.5px] border-ink font-mono">
                  <div className="border-r border-white/50 p-3.5">
                    <div className="label text-white/70">Jupiter depth</div>
                    <div className="mt-2 text-sm font-semibold tabular-nums">
                      ${m.v2DepthUsdc.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-3.5">
                    <div className="label text-white/70">Book skew / spread</div>
                    <div className="mt-2 text-sm font-semibold tabular-nums">
                      {m.orderbookTelemetry.bidAskSkew.toFixed(2)} /{" "}
                      {m.orderbookTelemetry.spreadBps} bps
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function IdentityCell({ k, v }: { k: string; v: string }) {
  return (
    <div className="min-w-0 bg-ink p-4">
      <dt className="font-mono text-[11px] text-paper/65">{k}</dt>
      <dd className="mt-2 truncate font-mono text-sm font-semibold" title={v}>
        {v}
      </dd>
    </div>
  );
}

function RecordRow({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-baseline gap-2 py-1.5">
      <dt className="shrink-0 text-ink/70">{k}</dt>
      <span className="mb-1 flex-1 border-b border-dotted border-ink/50" aria-hidden />
      <dd className="truncate font-semibold" title={v}>
        {v}
      </dd>
    </div>
  );
}
