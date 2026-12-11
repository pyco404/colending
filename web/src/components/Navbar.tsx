"use client";

import { CLUSTER_LABEL } from "@/lib/onchain";
import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Wallet, LogOut } from "lucide-react";
import { useWallet } from "./WalletProvider";

const NAV_ITEMS = [
  { href: "/", label: "Borrow" },
  { href: "/lab", label: "Lab" },
  { href: "/positions", label: "Positions" },
  { href: "/markets", label: "Markets" },
  { href: "/agent", label: "Agent" },
  { href: "/logs", label: "Audit log" },
  { href: "/developers", label: "Developers" },
];

export function Navbar() {
  const pathname = usePathname();
  const { address, providerLabel, connecting, connectWallet, disconnect } = useWallet();

  useEffect(() => {
    if (typeof window !== "undefined" && !window.location.hash) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [pathname]);

  const shortAddr = address ? `${address.slice(0, 6)}...${address.slice(-4)}` : null;

  return (
    <header className="sticky top-0 z-40 border-b-[1.5px] border-ink bg-paper/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1240px] items-center justify-between gap-3 px-4 py-3 sm:px-8">
        <div className="flex items-center gap-8">
          <Link href="/" className="group flex items-end gap-3" aria-label="Colending home">
            <span className="font-display text-[2rem] uppercase leading-[0.85] tracking-tight transition-colors group-hover:text-signal">
              Colending
            </span>
            <span className="label hidden pb-0.5 text-ink/70 lg:block">
              Exit-priced
              <br />
              <span className="mt-1 inline-block">lending</span>
            </span>
          </Link>

          <nav className="hidden items-center md:flex" aria-label="Main">
            {NAV_ITEMS.map((item) => {
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={`label relative px-3.5 py-2.5 transition-colors duration-200 ${
                    active ? "bg-ink text-paper" : "text-ink hover:text-signal"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          <span className="label hidden items-center gap-2 text-ink lg:inline-flex">
            <span className="pulse-dot h-2 w-2 bg-signal" />
            Status : {CLUSTER_LABEL}
          </span>

          {address ? (
            <div className="box flex items-center gap-2 px-3 py-2 font-mono text-xs">
              <span className="hidden text-ink/60 sm:inline">{providerLabel}</span>
              <span className="font-semibold">{shortAddr}</span>
              <button
                onClick={disconnect}
                title="Disconnect wallet"
                aria-label="Disconnect wallet"
                className="ml-1 text-ink/70 transition-colors hover:text-signal"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button onClick={connectWallet} disabled={connecting} className="btn !px-3 !py-2">
              <Wallet className="h-3.5 w-3.5" />
              {connecting ? "Connecting" : "Connect wallet"}
            </button>
          )}
        </div>
      </div>

      {/* Phone navigation */}
      <nav
        className="flex items-stretch overflow-x-auto border-t-[1.5px] border-ink md:hidden"
        aria-label="Main"
      >
        {NAV_ITEMS.map((item) => {
          const active = pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={`label flex-1 whitespace-nowrap border-r-[1.5px] border-ink px-3 py-3 text-center last:border-r-0 ${
                active ? "bg-ink text-paper" : "text-ink"
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
    </header>
  );
}
