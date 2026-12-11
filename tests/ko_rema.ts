import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { expect } from "chai";
import { KoRema } from "../target/types/ko_rema";

const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const USDC = (n: number) => new BN(Math.round(n * 1e6));

function memo(signer: PublicKey, decision: Record<string, unknown>): TransactionInstruction {
  return new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [{ pubkey: signer, isSigner: true, isWritable: false }],
    data: Buffer.from(JSON.stringify({ p: "ko-rema", ...decision }), "utf8"),
  });
}

async function expectError(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e: any) {
    const text = `${e?.error?.errorCode?.code ?? ""} ${e?.message ?? ""} ${(e?.logs ?? []).join(" ")}`;
    expect(text).to.contain(code);
    return;
  }
  expect.fail(`expected ${code}`);
}

describe("ko_rema", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.KoRema as Program<KoRema>;
  const conn = provider.connection;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const agent = Keypair.generate();
  const borrower = Keypair.generate();
  const stranger = Keypair.generate();

  const pda = (...seeds: (Buffer | Uint8Array)[]) =>
    PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const config = pda(Buffer.from("config"));
  const policy = pda(Buffer.from("policy"));
  const usdcVault = pda(Buffer.from("usdc_vault"));

  let usdcMint: PublicKey;
  let solMint: PublicKey;
  let market: PublicKey;
  let collateralVault: PublicKey;
  let loan: PublicKey;
  let credit: PublicKey;
  let borrowerUsdc: PublicKey;
  let borrowerSol: PublicKey;
  let agentUsdc: PublicKey;
  let agentSol: PublicKey;

  const policyParams = {
    maxDivergenceBps: 1500,
    maxSlippageBps: 300,
    baseLtvBps: 7000,
    minLtvBps: 3500,
    minOpeningHealthBps: 12500,
    maxHoldMinutes: 30,
    holdMinCexHealthBps: 10500,
    attackCostSafetyBps: 5000,
    perLoanCapUsdc: USDC(500),
  };

  const borrowAccounts = () => ({
    borrower: borrower.publicKey,
    agent: agent.publicKey,
    config,
    policy,
    market,
    loan,
    credit,
    collateralMint: solMint,
    usdcMint,
    collateralVault,
    usdcVault,
    borrowerCollateral: borrowerSol,
    borrowerUsdc,
    instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
  });

  const sellAccounts = () => ({
    agent: agent.publicKey,
    config,
    market,
    loan,
    credit,
    collateralMint: solMint,
    usdcMint,
    collateralVault,
    usdcVault,
    fillerCollateral: agentSol,
    fillerUsdc: agentUsdc,
    borrowerCollateral: borrowerSol,
    borrowerUsdc,
    instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
  });

  /** Agent-approved borrow: decision memo first, then the program instruction, co-signed. */
  async function borrow(collateral: number, requested: number, approved: number, exitValue: number, withMemo = true) {
    const ix = await program.methods
      .depositAndBorrow(new BN(collateral * 1e9), USDC(requested), USDC(approved), USDC(exitValue), 300)
      .accountsPartial(borrowAccounts())
      .instruction();
    const tx = new Transaction();
    if (withMemo) tx.add(memo(agent.publicKey, { t: "UNDERWRITE_DECISION", m: "sol", a: "APPROVE", usdc: approved }));
    tx.add(ix);
    return provider.sendAndConfirm(tx, [borrower, agent]);
  }

  before(async () => {
    for (const k of [agent, borrower, stranger]) {
      const sig = await conn.requestAirdrop(k.publicKey, 10 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    usdcMint = await createMint(conn, admin, admin.publicKey, null, 6);
    solMint = await createMint(conn, admin, admin.publicKey, null, 9);
    market = pda(Buffer.from("market"), solMint.toBuffer());
    collateralVault = pda(Buffer.from("collateral_vault"), market.toBuffer());
    loan = pda(Buffer.from("loan"), market.toBuffer(), borrower.publicKey.toBuffer());
    credit = pda(Buffer.from("borrower"), borrower.publicKey.toBuffer());

    borrowerUsdc = (await getOrCreateAssociatedTokenAccount(conn, admin, usdcMint, borrower.publicKey)).address;
    borrowerSol = (await getOrCreateAssociatedTokenAccount(conn, admin, solMint, borrower.publicKey)).address;
    agentUsdc = (await getOrCreateAssociatedTokenAccount(conn, admin, usdcMint, agent.publicKey)).address;
    agentSol = (await getOrCreateAssociatedTokenAccount(conn, admin, solMint, agent.publicKey)).address;
    await mintTo(conn, admin, solMint, borrowerSol, admin, 100n * 10n ** 9n);
    await mintTo(conn, admin, usdcMint, borrowerUsdc, admin, 50n * 10n ** 6n); // for interest
    await mintTo(conn, admin, usdcMint, agentUsdc, admin, 10_000n * 10n ** 6n); // the devnet filler
  });

  it("initializes config, rulebook and the USDC vault", async () => {
    await program.methods
      .initialize(agent.publicKey, policyParams)
      .accountsPartial({ admin: admin.publicKey, config, policy, usdcMint, usdcVault })
      .rpc();
    const c = await program.account.config.fetch(config);
    expect(c.agent.toBase58()).to.eq(agent.publicKey.toBase58());
    const p = await program.account.policy.fetch(policy);
    expect(p.authority.toBase58()).to.eq(admin.publicKey.toBase58());
    expect(p.perLoanCapUsdc.toNumber()).to.eq(500e6);
  });

  it("the agent cannot change its own rulebook", async () => {
    await expectError(
      program.methods
        .updatePolicy({ ...policyParams, perLoanCapUsdc: USDC(1_000_000) })
        .accountsPartial({ authority: agent.publicKey, config, policy })
        .signers([agent])
        .rpc(),
      "Unauthorized"
    );
    await expectError(
      program.methods.setPolicyAuthority(agent.publicKey).accountsPartial({ authority: admin.publicKey, config, policy }).rpc(),
      "AgentCannotOwnPolicy"
    );
  });

  it("the admin writes the rulebook text in pieces", async () => {
    await program.methods.setPolicyText("# Ko-Rema rulebook\n", false).accountsPartial({ authority: admin.publicKey, config, policy }).rpc();
    await program.methods.setPolicyText("- maxDivergenceBps (1500)\n", true).accountsPartial({ authority: admin.publicKey, config, policy }).rpc();
    const p = await program.account.policy.fetch(policy);
    expect(p.text).to.eq("# Ko-Rema rulebook\n- maxDivergenceBps (1500)\n");
  });

  it("opens a market and funds the pool", async () => {
    await program.methods
      .initMarket({ maxLoanCapUsdc: USDC(500), liquidationThresholdBps: 8200, annualInterestBps: 800 })
      .accountsPartial({ admin: admin.publicKey, config, collateralMint: solMint, market, collateralVault })
      .rpc();
    const adminUsdc = (await getOrCreateAssociatedTokenAccount(conn, admin, usdcMint, admin.publicKey)).address;
    await mintTo(conn, admin, usdcMint, adminUsdc, admin, 2_000n * 10n ** 6n);
    await program.methods
      .fundLiquidity(USDC(2_000))
      .accountsPartial({ admin: admin.publicKey, config, usdcMint, usdcVault, adminUsdc })
      .rpc();
    const c = await program.account.config.fetch(config);
    expect(c.availableLiquidity.toNumber()).to.eq(2_000e6);
  });

  it("refuses an agent approval that is not preceded by a decision memo", async () => {
    await expectError(borrow(10, 100, 90, 600, false), "MissingDecisionMemo");
  });

  it("refuses a loan the real agent did not sign", async () => {
    const ix = await program.methods
      .depositAndBorrow(new BN(10e9), USDC(100), USDC(90), USDC(600), 300)
      .accountsPartial({ ...borrowAccounts(), agent: stranger.publicKey })
      .instruction();
    const tx = new Transaction().add(memo(stranger.publicKey, { t: "x" }), ix);
    await expectError(provider.sendAndConfirm(tx, [borrower, stranger]), "Unauthorized");
  });

  it("enforces the request, the per loan cap and the opening health floor on chain", async () => {
    await expectError(borrow(10, 100, 120, 600), "ExceedsRequest");
    await expectError(borrow(100, 900, 600, 9000), "ExceedsPerLoanCap");
    // exit 100 x 82% / 75 = 1.093 < 1.18
    await expectError(borrow(10, 100, 75, 100), "OpeningHealthTooLow");
  });

  it("enforces the agent-set exposure cap (half the cost to fake the price)", async () => {
    const tx = new Transaction().add(
      memo(agent.publicKey, { t: "MARKET_REPRICED", m: "sol", cap: 50 }),
      await program.methods
        .setExposureCap(USDC(50))
        .accountsPartial({ signer: agent.publicKey, config, market, instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
        .instruction()
    );
    await provider.sendAndConfirm(tx, [agent]);
    await expectError(borrow(10, 100, 60, 600), "ExceedsExposureCap");
    const reset = new Transaction().add(
      memo(agent.publicKey, { t: "MARKET_REPRICED", m: "sol", cap: 0 }),
      await program.methods
        .setExposureCap(new BN(0))
        .accountsPartial({ signer: agent.publicKey, config, market, instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
        .instruction()
    );
    await provider.sendAndConfirm(reset, [agent]);
  });

  it("pauses the market and refuses new loans until unpaused", async () => {
    const pause = new Transaction().add(
      memo(agent.publicKey, { t: "CIRCUIT_BREAKER_TRIPPED", m: "sol" }),
      await program.methods.pauseMarket().accountsPartial({ signer: agent.publicKey, config, market, instructions: SYSVAR_INSTRUCTIONS_PUBKEY }).instruction()
    );
    await provider.sendAndConfirm(pause, [agent]);
    await expectError(borrow(10, 100, 90, 600), "MarketPaused");
    // A stranger cannot unpause.
    const bad = new Transaction().add(
      memo(stranger.publicKey, { t: "x" }),
      await program.methods.unpauseMarket().accountsPartial({ signer: stranger.publicKey, config, market, instructions: SYSVAR_INSTRUCTIONS_PUBKEY }).instruction()
    );
    await expectError(provider.sendAndConfirm(bad, [stranger]), "Unauthorized");
    const unpause = new Transaction().add(
      memo(agent.publicKey, { t: "CIRCUIT_BREAKER_RESET", m: "sol" }),
      await program.methods.unpauseMarket().accountsPartial({ signer: agent.publicKey, config, market, instructions: SYSVAR_INSTRUCTIONS_PUBKEY }).instruction()
    );
    await provider.sendAndConfirm(unpause, [agent]);
    expect((await program.account.market.fetch(market)).status).to.eq(0);
  });

  it("opens an agent-sized loan: collateral in, USDC out, one tx", async () => {
    const before = (await getAccount(conn, borrowerUsdc)).amount;
    await borrow(10, 400, 300, 600);
    const l = await program.account.loan.fetch(loan);
    expect(l.status).to.eq(1);
    expect(l.principalUsdc.toNumber()).to.eq(300e6);
    expect(l.healthBps).to.eq(16400); // 600 x 0.82 / 300
    expect((await getAccount(conn, borrowerUsdc)).amount - before).to.eq(300_000_000n);
    expect((await getAccount(conn, collateralVault)).amount).to.eq(10_000_000_000n);
    expect((await program.account.market.fetch(market)).exposureUsdc.toNumber()).to.eq(300e6);
    const c = await program.account.borrowerCredit.fetch(credit);
    expect(c.wallet.toBase58()).to.eq(borrower.publicKey.toBase58());
    await expectError(borrow(10, 100, 50, 600), "LoanAlreadyOpen");
  });

  it("partially unwinds: the agent fills the chunk at the quote and the loan stays open", async () => {
    const tx = new Transaction().add(
      memo(agent.publicKey, { t: "DEFENSE_DECISION", a: "PARTIAL_UNWIND", pct: 30 }),
      await program.methods
        .partialUnwind(new BN(3e9), USDC(100), USDC(97), 14000)
        .accountsPartial(sellAccounts())
        .instruction()
    );
    await provider.sendAndConfirm(tx, [agent]);
    const l = await program.account.loan.fetch(loan);
    expect(l.status).to.eq(1);
    expect(l.collateralAmount.toNumber()).to.eq(7e9);
    expect(l.principalUsdc.toNumber()).to.be.within(200e6, 200.01e6); // 300 + a few seconds of interest - 100
    expect(l.healthBps).to.eq(14000);
    // Fill below the minimum is refused.
    const bad = new Transaction().add(
      memo(agent.publicKey, { t: "DEFENSE_DECISION" }),
      await program.methods.partialUnwind(new BN(1e9), USDC(10), USDC(11), 14000).accountsPartial(sellAccounts()).instruction()
    );
    await expectError(provider.sendAndConfirm(bad, [agent]), "SlippageExceeded");
  });

  it("only the agent can sell collateral", async () => {
    const strangerUsdc = (await getOrCreateAssociatedTokenAccount(conn, admin, usdcMint, stranger.publicKey)).address;
    const strangerSol = (await getOrCreateAssociatedTokenAccount(conn, admin, solMint, stranger.publicKey)).address;
    const tx = new Transaction().add(
      memo(stranger.publicKey, { t: "x" }),
      await program.methods
        .liquidate(new BN(7e9), USDC(1), USDC(1), 0)
        .accountsPartial({ ...sellAccounts(), agent: stranger.publicKey, fillerCollateral: strangerSol, fillerUsdc: strangerUsdc })
        .instruction()
    );
    await expectError(provider.sendAndConfirm(tx, [stranger]), "Unauthorized");
  });

  it("repays: collateral back, credit counts written by the program", async () => {
    await program.methods
      .repay()
      .accountsPartial({
        borrower: borrower.publicKey,
        config,
        market,
        loan,
        credit,
        collateralMint: solMint,
        usdcMint,
        collateralVault,
        usdcVault,
        borrowerCollateral: borrowerSol,
        borrowerUsdc,
      })
      .signers([borrower])
      .rpc();
    const l = await program.account.loan.fetch(loan);
    expect(l.status).to.eq(2);
    expect((await getAccount(conn, borrowerSol)).amount).to.eq(97_000_000_000n);
    const c = await program.account.borrowerCredit.fetch(credit);
    expect(c.loansRepaid).to.eq(1);
    expect(Array.from(c.recent)).to.deep.eq([0, 0, 1]);
    expect((await program.account.market.fetch(market)).exposureUsdc.toNumber()).to.eq(0);
  });

  it("the agent writes the credit tier; nobody else can", async () => {
    const ix = await program.methods
      .updateCreditTier(1)
      .accountsPartial({ agent: agent.publicKey, config, credit, instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
      .instruction();
    await provider.sendAndConfirm(new Transaction().add(memo(agent.publicKey, { t: "CREDIT", tier: "good" }), ix), [agent]);
    expect((await program.account.borrowerCredit.fetch(credit)).tier).to.eq(1);
    const bad = await program.methods
      .updateCreditTier(2)
      .accountsPartial({ agent: stranger.publicKey, config, credit, instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
      .instruction();
    await expectError(provider.sendAndConfirm(new Transaction().add(memo(stranger.publicKey, { t: "x" }), bad), [stranger]), "Unauthorized");
  });

  it("reuses the loan account and liquidates: surplus USDC and leftover collateral go back", async () => {
    await borrow(10, 200, 200, 600);
    const usdcBefore = (await getAccount(conn, borrowerUsdc)).amount;
    // First chunk leaves debt open.
    const first = new Transaction().add(
      memo(agent.publicKey, { t: "LIQUIDATION_CHUNK", n: 1 }),
      await program.methods.liquidate(new BN(3e9), USDC(120), USDC(116), 9000).accountsPartial(sellAccounts()).instruction()
    );
    await provider.sendAndConfirm(first, [agent]);
    let l = await program.account.loan.fetch(loan);
    expect(l.status).to.eq(1);
    expect(l.collateralAmount.toNumber()).to.eq(7e9);
    // Second chunk covers the rest (about 80) with 20 surplus; 4 collateral left goes back.
    const second = new Transaction().add(
      memo(agent.publicKey, { t: "LIQUIDATION_CHUNK", n: 2 }),
      await program.methods.liquidate(new BN(3e9), USDC(100), USDC(97), 0).accountsPartial(sellAccounts()).instruction()
    );
    await provider.sendAndConfirm(second, [agent]);
    l = await program.account.loan.fetch(loan);
    expect(l.status).to.eq(3);
    expect(l.collateralAmount.toNumber()).to.eq(0);
    const surplus = Number((await getAccount(conn, borrowerUsdc)).amount - usdcBefore) / 1e6;
    expect(surplus).to.be.within(19.99, 20.0001);
    expect((await getAccount(conn, borrowerSol)).amount).to.eq(91_000_000_000n); // 97 - 10 + 4
    const c = await program.account.borrowerCredit.fetch(credit);
    expect(c.loansLiquidated).to.eq(1);
    expect(Array.from(c.recent)).to.deep.eq([0, 1, 2]);
    const m = await program.account.market.fetch(market);
    expect(m.exposureUsdc.toNumber()).to.eq(0);
    expect(m.badDebtUsdc.toNumber()).to.eq(0);
    const cfg = await program.account.config.fetch(config);
    expect(cfg.totalLentUsdc.toNumber()).to.eq(0);
  });

  it("the replay feed price is written only by the admin or the demo key, never the agent", async () => {
    const demo = stranger;
    await program.methods.setDemoAuthority(demo.publicKey).accountsPartial({ admin: admin.publicKey, config }).rpc();
    await expectError(
      program.methods.setDemoAuthority(agent.publicKey).accountsPartial({ admin: admin.publicKey, config }).rpc(),
      "AgentCannotOwnPolicy"
    );
    await program.methods.setReplayPrice(new BN(1_000_000 * 1e8)).accountsPartial({ signer: demo.publicKey, config, market }).signers([demo]).rpc();
    expect((await program.account.market.fetch(market)).replayPriceE8.toString()).to.eq(String(1_000_000 * 1e8));
    await expectError(
      program.methods.setReplayPrice(new BN(1)).accountsPartial({ signer: agent.publicKey, config, market }).signers([agent]).rpc(),
      "Unauthorized"
    );
  });
});
