# How I used AI to build Ko-Rema

I built Ko-Rema during ETHGlobal Agentic Markets with AI coding assistants. This note explains how, so the commit history is easy to read.

## The first five commits

The first five commits (`15fa13e` to `b33184a`) all landed on Dec 4 at 23:41 UTC.

I worked on the first version locally in Gemini (Antigravity). Gemini wasn't connected to GitHub. My first session there started at 23:03 UTC the same evening. I started by researching the idea against the judging criteria and checking for existing projects. Then Gemini scaffolded the project from my spec.

I pushed that scaffold in one go, split by area:

- shared types
- contracts
- agent core
- agent loops
- web app

The Gemini session logs, with timestamps, are available on request.

About 15,900 of the lines in the first commit are `package-lock.json`. The rest of that first version was a starting point, and very little of it survived unchanged.

## Everything after that

Every commit after the first five is a small, separate step, pushed as I went. Some examples:

- the contracts, HCS topics and pools deployed on Hedera testnet
- the real SaucerSwap QuoterV2 pricing and the cost to fake
- the AI defense decisions: the AI decides off chain, the agent carries the decision out on chain
- the ENSv2 rulebook, credit names and Enhanced Access Control
- HCS-10 and x402
- the mainnet run
- the UI redesign
- many fixes found by using the live app

`git log` shows each one.

## Who did what

- **Me:** the idea, the design of the safety rules, and which sponsor tech does which job. I tested every on chain path and checked every number in the README against HashScan.
- **AI coding assistants (Gemini in Antigravity, then Claude Code):** wrote and refactored code to my instructions, reviewed the code, and helped draft the docs.
- **Inside the product:** Claude (Anthropic, `claude-sonnet-5-5` by default) is the agent's own model when `ANTHROPIC_API_KEY` is set; GLM (by Z.ai), Gemini or OpenAI is the second choice. The model proposes loan terms and judges whether a price move is real, and fixed rules check every decision it makes. With no model available, the fixed rules decide alone.
- **Demo video:** the voice over was made with ElevenLabs.
