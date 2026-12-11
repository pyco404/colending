"use client";

import { useEffect, useState } from "react";
import { fetchHeartbeat, fetchLogs, type AgentHeartbeat, type LogEntry } from "@/lib/api";
import { eventLine, timeAgo } from "@/lib/plain";
import { PixelAgent } from "@/components/art/PixelAgent";

const STEPS = [
  {
    n: "01",
    title: "Asks the exchanges",
    body: "Reads the price from Pyth, Coinbase, KuCoin, Gate and MEXC, never from the pool it lends on. For jitoSOL it uses SOL times the Jito stake pool rate.",
  },
  {
    n: "02",
    title: "Asks what it really sells for",
    body: "Gets a real Jupiter sell quote for your exact amount on Solana mainnet. It lends against the lower of the two prices.",
  },
  {
    n: "03",
    title: "Prices the cost of faking it",
    body: "Works out how much buying it would take to push the pool and every exchange high enough to profit, and keeps lending under half of that.",
  },
  {
    n: "04",
    title: "Decides, writes it down, keeps watching",
    body: "An AI picks the terms inside a rulebook it cannot edit, logs its reason on Solana before acting, then guards the loan: hold through a fake dump, sell in chunks in a real crash.",
  },
];

export function HowItDecides() {
  return (
    <section aria-labelledby="how-title" className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b-[1.5px] border-ink pb-3">
        <h2 id="how-title" className="font-display text-4xl uppercase leading-none sm:text-5xl">
          How it decides
        </h2>
        <span className="label text-ink/70">Four checks before every loan</span>
      </div>
      <ol className="grid gap-px border-[1.5px] border-ink bg-ink sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((s) => (
          <li key={s.n} className="bg-paper p-5">
            <div className="font-mono text-xs text-signal">{s.n}</div>
            <div className="mt-2 font-display text-2xl uppercase leading-tight">{s.title}</div>
            <p className="mt-3 text-[14px] leading-relaxed text-ink/85">{s.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The agent's own recent decisions, read live from the memos on its Solana transactions. */
export function AgentActivity() {
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [beat, setBeat] = useState<AgentHeartbeat | null>(null);
  const [, setTick] = useState(0);

  // The agent's loops report when they last checked; re-render every second so the clock moves.
  useEffect(() => {
    let alive = true;
    const load = () => fetchHeartbeat().then((b) => alive && setBeat(b)).catch(() => {});
    load();
    const poll = setInterval(() => document.visibilityState === "visible" && load(), 10_000);
    const tick = setInterval(() => setTick((t) => t + 1), 1000);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetchLogs();
        if (!alive) return;
        setLogs(res.logs.filter((l) => l.record));
        setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    };
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), 20_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const lines = (logs || [])
    .slice()
    .sort((a, b) => Number(b.blockTime ?? 0) - Number(a.blockTime ?? 0))
    .map((l) => ({ l, line: eventLine(l) }))
    .filter((x) => x.line)
    // Repeated checks of the same thing within minutes: show it once.
    .filter((x, i, all) => !all.slice(0, i).some((y) => y.line!.title === x.line!.title && Math.abs(Number(y.l.blockTime ?? 0) - Number(x.l.blockTime ?? 0)) < 300))
    .slice(0, 6);

  return (
    <section aria-labelledby="activity-title" className="box bg-ink text-paper">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b-[1.5px] border-paper/40 p-5 sm:px-6">
        <div className="flex items-center gap-3">
          <PixelAgent mood="ok" className="h-10 w-auto shrink-0" />
          <div>
            <h2 id="activity-title" className="font-display text-2xl uppercase leading-none sm:text-3xl">
              What the agent did lately
            </h2>
            <p className="mt-1.5 font-mono text-[11px] text-paper/70">
              It runs on its own, around the clock. Below: its latest decisions, read from its public memos on Solana.
            </p>
          </div>
        </div>
        <span className="inline-flex items-center gap-2 font-mono text-[11px] text-paper/75">
          <span className="h-2 w-2 animate-pulse bg-borrow" /> live
        </span>
      </div>
      {beat?.loops && (
        <div className="grid gap-px border-b-[1.5px] border-paper/40 bg-paper/20 sm:grid-cols-2">
          <Pulse
            label="Answering loan requests"
            everySec={null}
            lastAt={beat.loops.underwrite.lastDecisionAt}
          />
          <Pulse
            label="Re-checking every market and open loan"
            everySec={beat.loops.defense.everySec}
            lastAt={beat.loops.defense.lastCheckAt}
          />
        </div>
      )}
      {failed && !logs ? (
        <p className="p-5 font-mono text-xs text-paper/75 sm:px-6">The agent is waking up. Its log will appear here in a moment.</p>
      ) : !logs ? (
        <p className="p-5 font-mono text-xs text-paper/75 sm:px-6">Reading the agent&apos;s log on Solana...</p>
      ) : (
        <ul className="divide-y divide-paper/20">
          {lines.map(({ l, line }) => (
            <li key={l.signature} className="grid gap-1 px-5 py-3.5 sm:grid-cols-[1fr_auto] sm:gap-4 sm:px-6">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 ${line!.tone === "ok" ? "bg-borrow" : line!.tone === "stop" ? "bg-signal" : "bg-coin"}`}
                    aria-hidden
                  />
                  <span className="text-[15px] font-semibold">{line!.title}</span>
                </div>
                {line!.body && <p className="mt-1 line-clamp-2 pl-4 text-[13px] leading-relaxed text-paper/75">{line!.body}</p>}
              </div>
              <div className="flex gap-3 pl-4 font-mono text-[11px] text-paper/60 sm:flex-col sm:items-end sm:gap-1 sm:pl-0">
                <span>{timeAgo(l.blockTime)}</span>
                <a
                  className="underline decoration-paper/40 underline-offset-4 hover:text-paper"
                  href={l.explorer}
                  target="_blank"
                  rel="noreferrer"
                >
                  proof on Solscan
                </a>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Pulse({ label, everySec, lastAt }: { label: string; everySec: number | null; lastAt: number | null }) {
  const ago = lastAt ? Math.max(0, Math.round((Date.now() - lastAt) / 1000)) : null;
  return (
    <div className="flex items-center gap-3 bg-ink px-5 py-3 sm:px-6">
      <span className="relative flex h-2.5 w-2.5 shrink-0">
        <span className="absolute inline-flex h-full w-full animate-ping bg-borrow opacity-60" />
        <span className="relative inline-flex h-2.5 w-2.5 bg-borrow" />
      </span>
      <div className="min-w-0">
        <div className="text-[13px] font-semibold">{label}</div>
        <div className="font-mono text-[11px] text-paper/65">
          {everySec == null
            ? `the moment one arrives${ago != null ? `, last decision ${ago < 2 ? "just now" : `${ago} s ago`}` : ""}`
            : `every ${everySec} s${ago != null ? `, last check ${ago < 2 ? "just now" : `${ago} s ago`}` : ", starting up"}`}
        </div>
      </div>
    </div>
  );
}
