# Ko-Rema

Desk is a Solana port of Ko-Rema (github.com/0xNexuz/ko-rema), MIT licensed.

> **Every lender reads a price as a fact. Ko-Rema treats it as a claim.**

**Bonzo attack, replayed live on Solana devnet:** a normal lender pays out $500 against 3 ORCA. Ko-Rema pays $0, refuses the loan and pauses ORCA, with its reason written on Solana in the same transaction.

Ko-Rema is an AI lending agent on Solana. You deposit SOL, jitoSOL, JUP or ORCA and borrow USDC. Before it lends, and while your loan is open, the agent asks one question every lender skips: **is this price real?** It checks Pyth and the exchanges, the real Jupiter sell quote for your exact size, and what it would cost someone to fake the price, then acts differently depending on the answer.

Loans run on **devnet** with free test tokens. Every price and every sell quote comes from **mainnet**, read only, so the numbers are real.

**Program (devnet):** [`6iPADawRVHc4WBofh4hCDxvQXLcACEtbHnubqkFqvR2`](https://solscan.io/account/6iPADawRVHc4WBofh4hCDxvQXLcACEtbHnubqkFqvR2?cluster=devnet) · **Live app:** [korema.vercel.app](https://korema.vercel.app) · **Agent status:** [ko-rema-agent.onrender.com/health](https://ko-rema-agent.onrender.com/health)

Originally built on Hedera for [ETHGlobal Agentic Markets](https://ethglobal.com/events/agenticmarkets); this is the Solana port. How I used AI to build it: [AI_USAGE.md](AI_USAGE.md).

**Check it from your terminal, no keys needed** (after `npm install`):

- `npm run verify` reads the program's accounts on devnet, checks that the agent's `/agent` key is the key the program trusts, asks the agent for a live quote and compares it with a Jupiter quote fetched on your machine, then lists the agent's latest decision memos straight from the RPC.
- `npm run credit -- <wallet>` reads any borrower's credit account. Your credit follows your wallet: any lender can read it and price you from it, not only Ko-Rema.

![Ko-Rema home page](docs/images/hero.jpg)

---

## The story behind it

On July 11, 2026, Bonzo Lend, the largest lending app on Hedera, lost about **$9 million**. The attacker deposited roughly 250 SAUCE tokens, worth about **$3**, then fed a fake price into the third-party price feed (the "oracle") that Bonzo relied on. For a moment the feed said those tokens were worth a fortune, and the attacker borrowed against that number ([The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960)).

Bonzo's own contracts worked exactly as designed. The flaw was the question they asked: *"what does the price feed say this is worth?"*

Ko-Rema asks a different question: *"if I had to sell this collateral right now, how much USDC would I really get?"* Nobody could have sold $3 of tokens for $9 million, so a lender that checks the exit would have refused the loan. We built that lender, then replayed the same attack against it on Solana devnet with ORCA as the thin market. It refused the loan, paused the market, and logged why.

---

## How it tells a real price from a fake one

| What is happening | The evidence | A naive lender | Ko-Rema |
|---|---|---|---|
| Fake oracle price (the Bonzo attack) | The oracle jumps, Jupiter and the exchanges don't | Lends against it, loses the loan | **Refuses and pauses the market** |
| Pumped pool | Jupiter's route jumps, the exchanges don't | Lends against the pumped price | **Refuses and pauses the market** |
| Everything faked at once by a funded attacker | Every price agrees | Lends against it | **Lends only what is cheaper than faking the price.** It measures live what it would cost to push Jupiter's routes and every exchange book far enough to profit (ORCA: hundreds of thousands of dollars; SOL and jitoSOL: tens of millions; the Lab shows today's number) and keeps total lending in the market under half of that. The agent writes that cap into the market's account, and the program enforces it |
| Pool dumped to force liquidations | Jupiter's quote crashes 45%, the exchanges don't, the loan is still safe at the exchange price | Sells the collateral into the crash, handing it to the attacker cheap | **Holds.** The AI reads the raw evidence (pool vs exchanges, order book, recent trades) and classifies the move as a manufactured dump, a real move, or unsure. Holding is the safe default whenever the rulebook permits it (30 minutes, exchange health above 1.05, re-checked every 3 minutes), so the agent never sells into a suspected dump even if the AI is down |
| jitoSOL trades below what it redeems for | jitoSOL is under its Jito stake pool value on Jupiter, SOL itself is flat | Sells the jitoSOL at the discount, the borrower eats it | **Holds.** jitoSOL has a second exit: the stake pool redeems it for SOL. A discount to that is a depeg, not a loss |
| Real crash | Jupiter and the exchanges fall together | Dumps everything at once | **Liquidates**, in as many chunks as live Jupiter depth requires to stay inside the 3% slippage cap (one if the route can take it all) |

Each row is a button on the [Lab page](https://korema.vercel.app/lab): it takes today's live market, changes one thing, and runs the agent's real code and model. The first row also runs for real on devnet from the Borrow page.

---

## How a loan works

1. **You ask.** Pick a collateral token (SOL, jitoSOL, JUP or ORCA), an amount, and how much USDC you want.
2. **The agent gets two numbers from two different places.** An oracle price that does not read the pools it sells into: the lowest of Pyth (mainnet price accounts) and exchange spot prices (Coinbase and KuCoin for SOL, Gate and MEXC for JUP and ORCA); for jitoSOL, the lowest SOL price times the Jito stake pool rate read from mainnet. And a real sell quote for your exact amount from the Jupiter quote API on mainnet.
3. **It uses the lower one.** `collateral value = min(oracle value, exit quote)`. If the two disagree by more than 15% in either direction, that is treated as an attack: the loan is refused and the market is paused.
4. **It approves a size, with its reason attached.** The agent co-signs a `deposit_and_borrow` transaction for the size it approved. The first instruction is an SPL Memo with its decision; the program refuses any agent action that is not directly preceded by one.
5. **You sign and send.** Your collateral goes into the market's vault and the USDC comes to your wallet in the same transaction. The agent keeps watching the loan. When the exit value gets close to the debt, the AI decides whether to wait, sell part of the collateral early (`partial_unwind`), or liquidate in a number of chunks it picks, and every one of those transactions carries its decision memo too.

![A live quote from the agent](docs/images/quote.jpg)

---

## How the agent decides

There are two layers. The AI chooses the strategy; fixed rules decide what it is allowed to do.

**1. Fixed safety rules** ([`agent/src/math/valuation.ts`](agent/src/math/valuation.ts)). Plain math, no AI. The AI's proposals are clamped to these before any transaction is sent. On chain, the `ko_rema` program enforces the hard limits again: the approved size never exceeds the request, the per-loan cap, the market cap, the exposure cap from the attack cost, available liquidity, an opening health floor against the exit value the agent reported, and that the market is not paused.

| Rule | Default |
|---|---|
| Collateral is worth the lower of oracle value and exit quote | always |
| Refuse and pause the market if the oracle and the real sell price differ (either way) by more than | 15% |
| Reopen the market once the two prices agree again (within half that gap) and no replay is running | automatic |
| Maximum loan-to-value, reduced as the exit gets worse | 70%, down to 35% |
| Maximum loan-to-value is also capped so every loan opens with exit health of at least 1.25 | per market: SOL 68%, jitoSOL 65.6%, JUP 62.4% |
| Liquidation capacity is shared: debt already open in a market counts against it | always |
| Total lending in a market stays under half the live cost to fake its price (Jupiter + every exchange book the oracle reads) | written to the Market account, enforced by the program |
| The oracle takes the lowest source, so an attacker has to push every one | always |
| May hold a loan below health 1 only if the pool is 15%+ below the exchanges, the exchange health is at least 1.05 and the hold has lasted under 30 minutes | from the rulebook |
| Never use a price older than its limit | 2 min for Pyth and exchange prices |
| Never lend more than could be sold within this much slippage | 3% |
| Hard cap per loan | 500 USDC |

**2. AI decisions** ([`agent/src/adapters/strategyAgent.ts`](agent/src/adapters/strategyAgent.ts)). An LLM makes two kinds of decision, and fixed rules clamp both before anything runs. Claude (`claude-sonnet-5-5` by default, set with `ANTHROPIC_MODEL`) answers first when `ANTHROPIC_API_KEY` is set and returns JSON that must match a fixed schema; GLM, Gemini or OpenAI (`LLM_PROVIDER`) is the second choice.

- **New loans.** It reads the real quotes, the exchange order book (skew, spread, recent trades) and the open book, and can tighten the loan-to-value or lend less than the rules allow. It can never lend more.
- **Open loans.** When a loan's exit health drops below 1.15, it chooses: hold, sell up to half the collateral early, or liquidate in a number of chunks it picks. Below 1.0 liquidation is forced, and no chunk may be bigger than what sells inside the 3% slippage cap ([`agent/src/loops/defense.ts`](agent/src/loops/defense.ts)).

The explanation you see is checked: if the model quotes any dollar figure or percentage the code did not compute, its text is replaced with one written from the computed numbers. If the model is down, times out (30 s) or returns invalid JSON, or no key is set, the fixed rules decide alone and the app says so.

---

## The program

[`programs/ko_rema`](programs/ko_rema/src/lib.rs), Anchor 0.32. Accounts are PDAs of the program:

| Account | Seeds | What it holds | Who can write it |
|---|---|---|---|
| `Config` | `config` | admin, the agent's key, the USDC mint, pool totals | admin |
| `Policy` | `policy` | the rulebook: gap limit, slippage, LTV range, opening health, hold limits, attack cost factor, per-loan cap, and its text | **the policy authority only; the agent key is refused** |
| `Market` | `market`, mint | status (active / paused), exposure, exposure cap, caps, liquidation threshold, bad debt | agent (status, exposure cap) and admin |
| Collateral vault / USDC vault | `collateral_vault`, market / `usdc_vault` | the tokens | the program |
| `Loan` | `loan`, market, borrower | collateral, principal, exit value at open, health, status | the program, on borrow / unwind / liquidate / repay |
| `BorrowerCredit` | `borrower`, wallet | tier, loans repaid and liquidated, recent outcomes | **the agent only**; derived from the wallet, so it cannot be moved or transferred |

Instructions: `init_market`, `deposit_and_borrow` (needs the agent's signature for the approved size), `repay`, `partial_unwind`, `liquidate`, `pause_market` / `unpause_market`, `set_exposure_cap`, `update_credit_tier`, plus admin setup. Every agent instruction checks, through the instructions sysvar, that the instruction right before it is an SPL Memo.

**Decision memos.** The memo is the full decision as JSON when it fits in the transaction. When it does not, the memo carries a compact record with the sha256 of the full one; the agent serves the full record at `/api/decisions/<sha256>` so anyone can hash it and compare. The app's Audit log reads the memos back from the RPC (`getSignaturesForAddress` on the agent's key).

**Credit.** Your tier moves your LTV ceiling (strong +3%, good +1.5%, impaired -15%), and any lender can read it with `npm run credit -- <wallet>`.

**Devnet sales.** Devnet has no real liquidity, so when the agent sells collateral it fills the sale itself at the live mainnet Jupiter quote for that exact chunk: it pays that USDC into the vault and receives the collateral. The program checks the minimum it was told to accept.

**The replay feed.** The fake price in the Bonzo replay is written to the ORCA Market account by a separate demo key (not the agent). The agent treats it as the oracle for 5 minutes after it is written; the rest of the time the oracle is Pyth and the exchanges.

---

## Ways in for other agents

| Way | How |
|---|---|
| Free REST | `POST /api/quote {marketKey, collateralAmount, requestedUsdc}`; `GET /api/markets`, `/api/logs`, `/api/policy`, `/api/credit/<wallet>` |
| Borrow | `POST /api/borrow {marketKey, collateralAmount, requestedUsdc, borrower}` returns the agent's decision and, when approved, a base64 transaction it has co-signed for the borrower to sign and send |
| Identity | `GET /agent`: the agent's public key, the program it signs for, its endpoints and track record. The program's `Config` account names the same key |
| x402, pay per answer | `POST /x402/assess` (0.0025 USDC) and `POST /x402/quote` (0.005 USDC), paid in USDC on Solana devnet with the `exact` scheme, settled by the x402.org facilitator. The first call answers `402` with the price; you pay only when there is an answer |

The [Developers page](https://korema.vercel.app/developers) has copy-paste code for each.

---

## For developers

```text
Wallet (Phantom / Solflare) ──► Next.js app (web/) ──► ko_rema program (Solana devnet)
                                   │      ▲                    ▲
                     reads PDAs ───┘      │ co-signed borrow   │ memo + approve / pause /
                                          │                    │ unwind / liquidate / credit
                                   Agent (agent/) ─────────────┘
                                   ├─ fixed safety rules
                                   ├─ AI strategy (LLM)
                                   ├─ Jupiter quote API (mainnet)
                                   ├─ Pyth (mainnet accounts) + Coinbase, KuCoin, Gate, MEXC
                                   └─ SPL Memo decision log
```

| Folder | What is in it |
|---|---|
| `programs/ko_rema/` | The Anchor program |
| `tests/` | Anchor tests (TypeScript, localnet) |
| `agent/` | The agent: safety rules, AI strategy, Jupiter, oracle, Solana client, underwriting, defence loop, REST API, x402 |
| `web/` | Next.js app: Borrow, Positions, Markets, Agent, Audit log, Lab, Developers |
| `scripts/` | Setup, end to end and keyless verification scripts |
| `shared/` | Types, PDAs, market list, the program IDL |
| `deployments/` | Deployed accounts per cluster, and the last end to end run |

### Run it

Needs Node 20+, the Solana CLI (3.x), Rust and Anchor 0.32 (`avm install 0.32.1`).

```bash
npm install
cp .env.example .env
npm run build:shared
npm run test:agent          # safety rules and strategy tests
npm run test:program        # anchor test: builds the program, runs tests/ on a local validator
```

Local validator:

```bash
anchor build && node scripts/sync-idl.mjs
solana-test-validator --reset --bpf-program 6iPADawRVHc4WBofh4hCDxvQXLcACEtbHnubqkFqvR2 target/deploy/ko_rema.so
npm run setup:solana -- --cluster localnet     # keys, test mints, rulebook, markets, pool; writes deployments/localnet.json
SOLANA_CLUSTER=localnet SOLANA_AGENT_KEYPAIR=keys/localnet/agent.json SOLANA_DEMO_KEYPAIR=keys/localnet/demo.json npm run dev:agent
NEXT_PUBLIC_SOLANA_CLUSTER=localnet NEXT_PUBLIC_SOLANA_RPC_URL=http://127.0.0.1:8899 npm run dev:web
```

Devnet (the admin wallet needs about 4 devnet SOL for the program's rent and setup):

```bash
anchor deploy --provider.cluster devnet
npm run setup:solana -- --cluster devnet
npm run dev:agent                                # SOLANA_CLUSTER=devnet from .env
npm run dev:web
```

End to end, through the agent's own modules (faucet, AI-sized borrow signed by a fresh wallet, a defense drill that sells part of the collateral, repay, credit update, Bonzo replay refused and paused):

```bash
npm run e2e:solana -- --cluster localnet --force-action PARTIAL_UNWIND
npm run e2e:solana -- --cluster devnet
```

`--force-action` is for runs without an LLM key: the drill still lowers the quotes, but the action is set by the operator and the memo says so. The run writes every signature to `deployments/<cluster>-e2e.json`; on devnet the landing page shows it as its proof.

In the app, **Get test tokens** mints devnet collateral and a little USDC for interest (plus devnet SOL for fees) to your wallet, and **Replay the Bonzo attack** runs the attack live against the agent. Nothing here signs on mainnet: the agent refuses to start with `SOLANA_CLUSTER=mainnet-beta`.

### Deployed (devnet)

| | Address |
|---|---|
| `ko_rema` program | [`6iPADawRVHc4WBofh4hCDxvQXLcACEtbHnubqkFqvR2`](https://solscan.io/account/6iPADawRVHc4WBofh4hCDxvQXLcACEtbHnubqkFqvR2?cluster=devnet) |
| Agent, markets, mints, vaults | [`deployments/devnet.json`](deployments/devnet.json) (Solscan links via `npm run verify`) |
