import { CLUSTER_LABEL, PROGRAM_ID, shortKey } from "@/lib/onchain";

export function Footer() {
  return (
    <footer className="border-t-[1.5px] border-ink">
      <div className="hazard h-3 w-full text-ink" aria-hidden />
      <div className="mx-auto flex max-w-[1240px] flex-col gap-3 px-4 py-6 sm:flex-row sm:items-end sm:justify-between sm:px-8">
        <div>
          <div className="font-display text-3xl uppercase leading-none">Colending</div>
          <p className="label mt-2 text-ink/70">Exit-priced lending on Solana</p>
        </div>
        <div className="label flex flex-wrap gap-x-5 gap-y-2 text-ink/80">
          <span>{CLUSTER_LABEL}</span>
          <span>{shortKey(PROGRAM_ID.toBase58())}</span>
          <a
            href="https://github.com/pyco404/colending"
            target="_blank"
            rel="noreferrer"
            className="underline decoration-signal decoration-2 underline-offset-4 hover:text-signal"
          >
            Source on GitHub
          </a>
        </div>
      </div>
    </footer>
  );
}
