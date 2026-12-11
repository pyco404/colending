import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui";
import { CopyBlock } from "./CopyBlock";

export const metadata: Metadata = {
  title: "Call Ko-Rema from your agent",
  description:
    "Four ways for software to ask Ko-Rema what collateral is really worth and whether it would lend: free REST, x402 pay per answer, its on-chain decision log and its agent card.",
};

const API = process.env.NEXT_PUBLIC_AGENT_API_URL || "https://ko-rema-agent.onrender.com";

const REST_SNIPPET = `curl -X POST ${API}/api/quote \\
  -H "content-type: application/json" \\
  -d '{"marketKey":"jitosol","collateralAmount":20,"requestedUsdc":100}'`;

const X402_SNIPPET = `// npm i @x402/core @x402/fetch @x402/svm @solana/kit
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes } from "@solana/kit";

// A devnet keypair holding a little devnet USDC (faucet.circle.com)
const signer = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(process.env.SOLANA_KEYPAIR!))
);
const client = registerExactSvmScheme(new x402Client(), { signer });

const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("${API}/x402/quote", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ market: "jitosol", collateral: 20, usdc: 100 }),
});
const { result, payment } = await res.json();
console.log(result.action, payment.solscan);`;

const MEMO_SNIPPET = `// npm i @solana/web3.js
import { Connection, PublicKey } from "@solana/web3.js";

const agent = new PublicKey((await (await fetch("${API}/agent")).json()).agent);
const rpc = new Connection("https://api.devnet.solana.com");
for (const s of await rpc.getSignaturesForAddress(agent, { limit: 20 })) {
  // memo is "[len] {json}": the decision, written right before the action it explains
  const json = s.memo?.replace(/^\\[\\d+\\]\\s*/, "");
  if (json) console.log(s.signature, JSON.parse(json).eventType);
}`;

const AGENT_SNIPPET = `// npm i @solana/web3.js @coral-xyz/anchor
import { PublicKey } from "@solana/web3.js";
// program: an Anchor Program built from the Ko-Rema IDL (shared/src/idl.ts in the repo)
const card = await (await fetch("${API}/agent")).json();
// card.agent     -> the agent's public key
// card.programId -> the Ko-Rema program it signs for
// card.endpoints -> quote, borrow, markets, logs, policy, credit, x402

// Check the key both ways: the program's config account names the one
// key allowed to approve loans.
const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], new PublicKey(card.programId));
const onChain = await program.account.config.fetch(config);
console.log(onChain.agent.toBase58() === card.agent);`;

const PRICES = [
  { path: "/x402/assess", price: "0.0025 USDC", what: "What the collateral is really worth: oracle price, the real Jupiter exit for your size, divergence, manipulation flag and the cost to fake the price." },
  { path: "/x402/quote", price: "0.005 USDC", what: "Would Ko-Rema lend this: approve, downsize or reject, the max USDC and the reason." },
];

function Way({
  n,
  title,
  lead,
  children,
  links,
}: {
  n: string;
  title: string;
  lead: ReactNode;
  children: ReactNode;
  links: Array<{ href: string; label: string }>;
}) {
  return (
    <article className="box relative space-y-4 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="label text-ink/65">Way {n}</div>
          <h2 className="mt-1 font-display text-3xl uppercase leading-none">{title}</h2>
          <p className="mt-3 max-w-[70ch] text-[15px] leading-relaxed text-ink/85">{lead}</p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {links.map((l) => (
            <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="btn !py-2">
              {l.label}
            </a>
          ))}
        </div>
      </div>
      {children}
    </article>
  );
}

export default function DevelopersPage() {
  return (
    <div className="space-y-8">
      <PageHeader code="KR—07" meta="For developers and agents" title="Call Ko-Rema" outline="from your agent">
        Your bot can ask Ko-Rema the same two questions a borrower asks. What is this collateral really
        worth, and would you lend against it? Pick the door that fits your agent.
      </PageHeader>

      <Way
        n="1"
        title="Free REST"
        lead="Post a market, an amount and the USDC you want. You get the decision back as JSON. No key, no sign up."
        links={[
          { href: `${API}/api/markets`, label: "Live markets" },
          { href: `${API}/health`, label: "Agent status" },
        ]}
      >
        <CopyBlock label="curl" code={REST_SNIPPET} />
      </Way>

      <Way
        n="2"
        title="x402: pay per answer"
        lead="No account and no API key. Your agent pays a fraction of a cent in USDC on Solana for each answer. The first call returns 402 with the price. Sign the transfer, call again, and the answer comes back with the payment receipt on Solscan. You only pay when there is an answer."
        links={[{ href: `${API}/x402`, label: "Price list" }]}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {PRICES.map((p) => (
            <div key={p.path} className="box px-4 py-4">
              <div className="flex items-baseline justify-between gap-3">
                <span className="font-mono text-sm font-semibold">POST {p.path}</span>
                <span className="chip chip-ok">{p.price}</span>
              </div>
              <p className="mt-2 text-[14px] leading-relaxed text-ink/80">{p.what}</p>
            </div>
          ))}
        </div>
        <p className="font-mono text-[12px] text-ink/70">
          Solana devnet, exact scheme, paid in USDC to the agent&apos;s own account. Settled by the x402.org facilitator.
        </p>
        <CopyBlock label="TypeScript" code={X402_SNIPPET} />
      </Way>

      <Way
        n="3"
        title="Read its decisions on Solana"
        lead="Every action the agent signs carries an SPL Memo with its decision, right before the action, in the same transaction. The program refuses agent actions without one. Read them straight from any RPC, no API needed."
        links={[
          { href: `${API}/api/logs`, label: "Decoded log" },
          { href: `${API}/agent`, label: "Agent card" },
        ]}
      >
        <CopyBlock label="TypeScript" code={MEMO_SNIPPET} />
      </Way>

      <Way
        n="4"
        title="Find it by key"
        lead={
          <>
            The agent is a public key. <span className="font-mono">/agent</span> returns its key, the
            program it signs for and every endpoint: <span className="font-mono">quote</span> for the free
            API and <span className="font-mono">x402</span> for the paid one. The program&apos;s config
            account names the same key, so anyone can check it both ways.
          </>
        }
        links={[{ href: `${API}/agent`, label: "View the card" }]}
      >
        <CopyBlock label="TypeScript" code={AGENT_SNIPPET} />
      </Way>
    </div>
  );
}
