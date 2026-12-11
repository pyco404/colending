"use client";

import React, { createContext, useCallback, useContext, useMemo, useState } from "react";
import { ConnectionProvider, WalletProvider as AdapterProvider, useWallet as useAdapterWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { Transaction, VersionedTransaction } from "@solana/web3.js";
import { getConnection, RPC_URL } from "@/lib/onchain";

type AnyTx = Transaction | VersionedTransaction;

interface WalletState {
  address: string | null;
  providerLabel: string | null;
  connecting: boolean;
  error: string | null;
  /** Connects Phantom if installed, else Solflare (which also has a web wallet). */
  connectWallet: () => Promise<void>;
  /** Signs with the connected wallet (adds the borrower's signature to a co-signed transaction). */
  signTransaction: (<T extends AnyTx>(tx: T) => Promise<T>) | null;
  /** Signs, sends and confirms a transaction the wallet pays for. Returns the signature. */
  sendTransaction: ((tx: Transaction) => Promise<string>) | null;
  disconnect: () => void;
}

const WalletContext = createContext<WalletState>({
  address: null,
  providerLabel: null,
  connecting: false,
  error: null,
  connectWallet: async () => {},
  signTransaction: null,
  sendTransaction: null,
  disconnect: () => {},
});

function Bridge({ children }: { children: React.ReactNode }) {
  const w = useAdapterWallet();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const connectWallet = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const installed = w.wallets.filter((x) => x.readyState === WalletReadyState.Installed);
      const pick =
        installed.find((x) => x.adapter.name === "Phantom") ??
        installed.find((x) => x.adapter.name === "Solflare") ??
        installed[0] ??
        w.wallets.find((x) => x.adapter.name === "Solflare");
      if (!pick) throw new Error("NO_WALLET");
      // Connect through the adapter directly so the click itself opens the wallet.
      if (w.wallet?.adapter.name !== pick.adapter.name) w.select(pick.adapter.name);
      await pick.adapter.connect();
    } catch (err) {
      const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
      setError(
        msg.includes("NO_WALLET")
          ? "No wallet found. Install Phantom or Solflare, then try again."
          : /reject|denied|4001|cancel/i.test(msg)
            ? "You cancelled the wallet connection."
            : "Your wallet didn't connect. Please try again."
      );
    } finally {
      setBusy(false);
    }
  }, [w]);

  const address = w.publicKey?.toBase58() ?? null;
  const signTransaction = useMemo(() => (w.signTransaction ? (<T extends AnyTx>(tx: T) => w.signTransaction!(tx)) : null), [w.signTransaction]);
  const sendTransaction = useMemo(
    () =>
      w.publicKey && w.sendTransaction
        ? async (tx: Transaction) => {
            const connection = getConnection();
            const sig = await w.sendTransaction(tx, connection);
            const latest = await connection.getLatestBlockhash("confirmed");
            await connection.confirmTransaction({ signature: sig, ...latest }, "confirmed");
            return sig;
          }
        : null,
    [w]
  );

  const disconnect = useCallback(() => {
    setError(null);
    w.disconnect().catch(() => {});
  }, [w]);

  return (
    <WalletContext.Provider
      value={{
        address,
        providerLabel: w.wallet?.adapter.name ?? null,
        connecting: busy || w.connecting,
        error,
        connectWallet,
        signTransaction,
        sendTransaction,
        disconnect,
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const wallets = useMemo(() => [new PhantomWalletAdapter(), new SolflareWalletAdapter()], []);
  return (
    <ConnectionProvider endpoint={RPC_URL}>
      <AdapterProvider wallets={wallets} autoConnect>
        <Bridge>{children}</Bridge>
      </AdapterProvider>
    </ConnectionProvider>
  );
}

export function useWallet() {
  return useContext(WalletContext);
}
