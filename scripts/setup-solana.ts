/**
 * Sets Ko-Rema up on a Solana cluster (localnet or devnet; never mainnet):
 *   test mints (authority: the demo key), initialize (config + rulebook + USDC vault), the rulebook
 *   text, the demo authority, the four markets, pool liquidity, and USDC for the agent to fill sales.
 * Writes deployments/<cluster>.json. Keys it generates go to keys/<cluster>/ (gitignored).
 *
 *   npx tsx scripts/setup-solana.ts --cluster localnet
 *   npx tsx scripts/setup-solana.ts --cluster devnet
 *
 * Env (optional): SOLANA_ADMIN_KEYPAIR (default ~/.config/solana/id.json), SOLANA_AGENT_KEYPAIR,
 * SOLANA_DEMO_KEYPAIR, SOLANA_RPC_URL, POOL_USDC (default 50000), AGENT_FILL_USDC (default 100000).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as dotenv from "dotenv";
import { AnchorProvider, BN, Program, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import {
  KO_REMA_IDL,
  KoRema,
  KoRemaDeployment,
  MARKET_KEYS,
  MarketKey,
  SOLANA_MARKETS,
  SolanaCluster,
  defaultRpcUrl,
  pdas,
} from "@ko-rema/shared";
import { DEFAULT_POLICY_TEXT, policyParams } from "../agent/src/adapters/policy.js";
import { parseKeypair } from "../agent/src/solana/chain.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function keyFor(cluster: string, name: string, env: string | undefined): Keypair {
  const fromEnv = env ? parseKeypair(env) : null;
  if (fromEnv) return fromEnv;
  const dir = path.resolve("keys", cluster);
  const file = path.join(dir, `${name}.json`);
  if (fs.existsSync(file)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
  fs.mkdirSync(dir, { recursive: true });
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log(`[setup] new ${name} key written to ${file}`);
  return kp;
}

async function main() {
  const cluster = (arg("cluster") ?? "localnet") as SolanaCluster;
  if (cluster !== "localnet" && cluster !== "devnet") throw new Error("Only localnet and devnet. Ko-Rema never writes to mainnet.");
  const rpcUrl = arg("rpc") ?? process.env.SOLANA_RPC_URL ?? defaultRpcUrl(cluster);
  const connection = new Connection(rpcUrl, "confirmed");

  const admin = parseKeypair(process.env.SOLANA_ADMIN_KEYPAIR || path.join(os.homedir(), ".config/solana/id.json"))!;
  const agent = keyFor(cluster, "agent", process.env.SOLANA_AGENT_KEYPAIR);
  const demo = keyFor(cluster, "demo", process.env.SOLANA_DEMO_KEYPAIR);
  console.log(`[setup] ${cluster} via ${rpcUrl}`);
  console.log(`[setup] admin ${admin.publicKey.toBase58()}  agent ${agent.publicKey.toBase58()}  demo ${demo.publicKey.toBase58()}`);

  // SOL for the agent (memo + action fees) and the demo key (faucet gas, mints).
  const fund = async (to: PublicKey, sol: number) => {
    const have = await connection.getBalance(to);
    if (have >= sol * LAMPORTS_PER_SOL * 0.5) return;
    if (cluster === "localnet") {
      const sig = await connection.requestAirdrop(to, sol * LAMPORTS_PER_SOL);
      await connection.confirmTransaction(sig, "confirmed");
    } else {
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
      await connection.sendTransaction(tx, [admin]).then((s) => connection.confirmTransaction(s, "confirmed"));
    }
  };
  if (cluster === "localnet") await fund(admin.publicKey, 20);
  await fund(agent.publicKey, cluster === "devnet" ? Number(process.env.AGENT_SOL ?? 0.5) : 10);
  await fund(demo.publicKey, cluster === "devnet" ? Number(process.env.DEMO_SOL ?? 1) : 10);

  const provider = new AnchorProvider(connection, new Wallet(admin), { commitment: "confirmed" });
  const program = new Program<KoRema>(KO_REMA_IDL, provider);
  const find = pdas(program.programId);
  const config = find.config();
  const policy = find.policy();
  const usdcVault = find.usdcVault();

  const depFile = path.resolve("deployments", `${cluster}.json`);
  const previous: KoRemaDeployment | null = fs.existsSync(depFile) ? JSON.parse(fs.readFileSync(depFile, "utf8")) : null;
  const existingConfig = await program.account.config.fetchNullable(config);

  // Mints: reuse the deployed ones when the program is already initialized.
  const usdcMint = existingConfig
    ? existingConfig.usdcMint
    : await createMint(connection, admin, demo.publicKey, null, 6);
  const mints = {} as Record<MarketKey, PublicKey>;
  for (const k of MARKET_KEYS) {
    const prior = previous?.programId === program.programId.toBase58() ? previous?.markets?.[k]?.mint : undefined;
    const priorOk = prior && (await program.account.market.fetchNullable(find.market(new PublicKey(prior))));
    mints[k] = priorOk ? new PublicKey(prior!) : await createMint(connection, admin, demo.publicKey, null, SOLANA_MARKETS[k].decimals);
  }

  if (!existingConfig) {
    await program.methods
      .initialize(agent.publicKey, {
        ...policyParams(),
        perLoanCapUsdc: new BN(policyParams().perLoanCapUsdc),
      })
      .accountsPartial({ admin: admin.publicKey, config, policy, usdcMint, usdcVault })
      .rpc();
    console.log("[setup] initialized config, rulebook and USDC vault");
    // The rulebook text, in pieces that fit a transaction.
    const text = DEFAULT_POLICY_TEXT;
    for (let i = 0; i < text.length; i += 700) {
      await program.methods
        .setPolicyText(text.slice(i, i + 700), i > 0)
        .accountsPartial({ authority: admin.publicKey, config, policy })
        .rpc();
    }
    await program.methods.setDemoAuthority(demo.publicKey).accountsPartial({ admin: admin.publicKey, config }).rpc();
    console.log("[setup] rulebook text and demo authority set");
  } else {
    console.log("[setup] config already initialized, keeping it");
  }

  const markets = {} as KoRemaDeployment["markets"];
  for (const k of MARKET_KEYS) {
    const info = SOLANA_MARKETS[k];
    const market = find.market(mints[k]);
    const collateralVault = find.collateralVault(market);
    if (!(await program.account.market.fetchNullable(market))) {
      await program.methods
        .initMarket({
          maxLoanCapUsdc: new BN(500_000_000),
          liquidationThresholdBps: info.liquidationThresholdBps,
          annualInterestBps: info.annualInterestBps,
        })
        .accountsPartial({ admin: admin.publicKey, config, collateralMint: mints[k], market, collateralVault })
        .rpc();
      console.log(`[setup] market ${info.symbol} opened at ${market.toBase58()}`);
    }
    markets[k] = { mint: mints[k].toBase58(), market: market.toBase58(), collateralVault: collateralVault.toBase58() };
  }

  // Pool liquidity, and USDC the agent pays when it fills a devnet sale at the mainnet Jupiter quote.
  const cfg = await program.account.config.fetch(config);
  const poolTarget = Number(process.env.POOL_USDC ?? 50_000) * 1e6;
  if (Number(cfg.availableLiquidity.toString()) < poolTarget / 2) {
    const adminUsdc = await getOrCreateAssociatedTokenAccount(connection, admin, usdcMint, admin.publicKey);
    await mintTo(connection, admin, usdcMint, adminUsdc.address, demo, BigInt(poolTarget));
    await program.methods
      .fundLiquidity(new BN(poolTarget))
      .accountsPartial({ admin: admin.publicKey, config, usdcMint, usdcVault, adminUsdc: adminUsdc.address })
      .rpc();
    console.log(`[setup] pool funded with ${poolTarget / 1e6} test USDC`);
  }
  const agentUsdc = await getOrCreateAssociatedTokenAccount(connection, admin, usdcMint, agent.publicKey);
  if (Number(agentUsdc.amount) < 10_000e6) {
    await mintTo(connection, admin, usdcMint, agentUsdc.address, demo, BigInt(Number(process.env.AGENT_FILL_USDC ?? 100_000) * 1e6));
    console.log("[setup] agent filler USDC minted");
  }

  const deployment: KoRemaDeployment = {
    cluster,
    programId: program.programId.toBase58(),
    admin: admin.publicKey.toBase58(),
    agent: agent.publicKey.toBase58(),
    demoAuthority: demo.publicKey.toBase58(),
    usdcMint: usdcMint.toBase58(),
    config: config.toBase58(),
    policy: policy.toBase58(),
    usdcVault: usdcVault.toBase58(),
    markets,
    createdAt: previous?.createdAt ?? new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(depFile), { recursive: true });
  fs.writeFileSync(depFile, JSON.stringify(deployment, null, 2) + "\n");
  console.log(`[setup] wrote ${depFile}`);
  console.log(`\nFor the agent's .env (${cluster}):\nSOLANA_CLUSTER=${cluster}\nSOLANA_RPC_URL=${rpcUrl}\nSOLANA_AGENT_KEYPAIR=${path.resolve("keys", cluster, "agent.json")}\nSOLANA_DEMO_KEYPAIR=${path.resolve("keys", cluster, "demo.json")}`);
}

main().catch((err) => {
  console.error("[setup] failed:", err);
  process.exit(1);
});
