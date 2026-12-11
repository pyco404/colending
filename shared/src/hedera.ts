// Legacy Hedera / ENS constants. Removed once the Solana port is complete.

/**
 * Converts a Hedera 0.0.<num> entity ID into its 20-byte long-zero EVM address.
 */
export function entityIdToEvmAddress(entityId: string): `0x${string}` {
  const parts = entityId.trim().split(".");
  if (parts.length !== 3) {
    throw new Error(`Invalid Hedera entity ID: ${entityId}`);
  }
  const shard = BigInt(parts[0]);
  const realm = BigInt(parts[1]);
  const num = BigInt(parts[2]);
  const packed = (shard << 128n) | (realm << 64n) | num;
  return `0x${packed.toString(16).padStart(40, "0")}`;
}

export const HEDERA_MAINNET_CONTRACTS = {
  htsPrecompile: "0x0000000000000000000000000000000000000167" as const,
  usdcTokenId: "0.0.456858",
  usdcAddress: entityIdToEvmAddress("0.0.456858"),
  usdcDecimals: 6,
  whbarTokenId: "0.0.1456986",
  whbarAddress: entityIdToEvmAddress("0.0.1456986"),
  whbarDecimals: 8,
  hbarxTokenId: "0.0.834116",
  hbarxAddress: entityIdToEvmAddress("0.0.834116"),
  hbarxDecimals: 8,
  sauceTokenId: "0.0.731861",
  sauceAddress: entityIdToEvmAddress("0.0.731861"),
  sauceDecimals: 6,
  saucerSwapV2QuoterId: "0.0.3949424",
  saucerSwapV2QuoterAddress: entityIdToEvmAddress("0.0.3949424"),
  saucerSwapV2RouterId: "0.0.3949434",
  saucerSwapV2RouterAddress: entityIdToEvmAddress("0.0.3949434"),
  saucerSwapV3OrderbookApi: "https://orderbook-api.saucerswap.finance",
  mirrorNodeUrl: "https://mainnet-public.mirrornode.hedera.com",
  rpcUrl: "https://mainnet.hashio.io/api",
  chainId: 295,
} as const;

export const HEDERA_TESTNET_CONTRACTS = {
  htsPrecompile: "0x0000000000000000000000000000000000000167" as const,
  saucerSwapV3OrderbookApi: "https://testnet-orderbook-api.saucerswap.finance",
  mirrorNodeUrl: "https://testnet.mirrornode.hedera.com",
  rpcUrl: "https://testnet.hashio.io/api",
  chainId: 296,
} as const;

/**
 * Canonical ENSv2 Sepolia testnet deployment addresses (Chain ID 11155111).
 */
export const ENSV2_SEPOLIA_CONTRACTS = {
  chainId: 11155111,
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe" as const,
  verifiableFactory: "0xDa70306C98E97eCe36F997a21368e53298572991" as const,
  permissionedResolverImpl: "0x115eb53F0c60696633855F90b138178Fb40b2b2C" as const,
  roleSetAddress: 1n,
  roleSetText: 16n,
} as const;

export const ENS_MARKET_RECORD_KEYS = [
  "loanbook",
  "hcsTopic",
  "haircut",
  "maxLTV",
  "capacity",
  "status",
] as const;

export const ENS_AGENT_RECORD_KEYS = [
  "hederaAccount",
  "hcsTopic",
  "loansUnderwritten",
  "attacksBlocked",
  "badDebtUsdc",
  "strategyModel",
] as const;

/**
 * Real write time, stored on chain next to the market and agent records. The agent writes it in the
 * same multicall as any changed record, so readers show when the records last changed.
 */
export const ENS_UPDATED_AT_KEY = "ko-rema.updatedAt" as const;

