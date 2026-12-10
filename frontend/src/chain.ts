// Browser wiring: CIP-30 wallet discovery, the provider (through the
// /blockfrost proxy of vite.config.ts) and the RewardAllocationContract.

import { Address, deserializeValue, fromValue } from "@meshsdk/core-cst";
import { BlockfrostProvider, type UTxO } from "@meshsdk/core";
import {
  chainNow,
  type Credential,
  hasBundledBlueprint,
  keyCredentialOf,
  PUBLIC_NETWORK_LAG_MS,
  RewardAllocationContract,
} from "vestdrop-off-chain";

declare const __CARDANO_NETWORK__: "preview" | "preprod" | "mainnet";

export const NETWORK = __CARDANO_NETWORK__;
export const NETWORK_ID = NETWORK === "mainnet" ? 1 : 0;

/** Lower bounds (vesting Claim, Cancel, Reclaim) trail the chain tip by this much. */
export const LOWER_BOUND_LAG_MS = PUBLIC_NETWORK_LAG_MS;

/**
 * Before the first tip is read, actions whose lower bound must be past a datum
 * time (Withdraw after `startTime`, Recover after `recoveryTime`, Reclaim
 * after `claimDeadline`) are offered this long after it by the wall clock: the
 * tip trails the clock (a minute or more on preprod) and the lower bound
 * trails the tip. Also the estimate shown for when such an action opens.
 */
export const ACTION_MARGIN_MS = 90_000;

/**
 * The lower bound a transaction built now would get: the chain tip (capped at
 * the wall clock) minus LOWER_BOUND_LAG_MS, exactly what `claimStream`,
 * `cancelStream` and `reclaim` use. An action is offered once this is past its
 * datum time, so a click is never refused because the tip lags the clock.
 */
export async function lowerBoundNow(s: Session): Promise<number> {
  return (await chainNow(s.provider)) - LOWER_BOUND_LAG_MS;
}

export const explorerTx = (hash: string): string =>
  `https://${NETWORK === "mainnet" ? "" : `${NETWORK}.`}cardanoscan.io/transaction/${hash}`;

/** The CIP-30 api object a wallet's `enable()` returns (the members used here). */
export interface Cip30Api {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
  getUtxos(): Promise<string[] | null | undefined>;
  getBalance(): Promise<string>;
  signTx(tx: string, partialSign?: boolean): Promise<string>;
  submitTx?(tx: string): Promise<string>;
  getCollateral?(params: { amount: string }): Promise<string[] | null | undefined>;
}

export interface InstalledWallet {
  id: string;
  name: string;
  icon: string;
  enable(): Promise<Cip30Api>;
}

/** The CIP-30 wallets injected into `window.cardano`. */
export function installedWallets(): InstalledWallet[] {
  const found: InstalledWallet[] = [];
  const seen = new Set<string>();
  for (const [id, w] of Object.entries(
    ((window as { cardano?: unknown }).cardano ?? {}) as Record<string, Partial<InstalledWallet> | undefined>,
  )) {
    if (!w || typeof w.enable !== "function" || typeof w.name !== "string") continue;
    // Some wallets register under two keys (e.g. a legacy alias).
    if (seen.has(w.name)) continue;
    seen.add(w.name);
    found.push({ id, name: w.name, icon: w.icon ?? "", enable: w.enable.bind(w) });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export interface Session {
  walletName: string;
  api: Cip30Api;
  address: string;
  credential: Credential;
  contract: RewardAllocationContract;
  provider: BlockfrostProvider;
}

const hexToBech32 = (hex: string): string => Address.fromBytes(hex as never).toBech32();

export async function connect(wallet: InstalledWallet): Promise<Session> {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "The off-chain library was built without a blueprint. Run `just build` at the repo root.",
    );
  }
  const api = await wallet.enable();
  const networkId = await api.getNetworkId();
  if (networkId !== NETWORK_ID) {
    throw new Error(
      `${wallet.name} is on ${networkId === 1 ? "mainnet" : "a testnet"}; switch it to ${NETWORK}.`,
    );
  }
  const address = hexToBech32(await api.getChangeAddress());
  const credential = keyCredentialOf(address);
  // One provider for queries, builds and submission (its cache is cleared on submit).
  const provider = new BlockfrostProvider("/blockfrost");
  const contract = new RewardAllocationContract({ provider, network: NETWORK, wallet: api });
  return { walletName: wallet.name, api, address, credential, contract, provider };
}

/** The wallet's balance (CIP-30 `getBalance`, a CBOR Value) as Mesh assets. */
export async function walletBalance(s: Session): Promise<{ unit: string; quantity: string }[]> {
  return fromValue(deserializeValue(await s.api.getBalance()));
}

/** Every UTxO at the allocation and the (shared) stream address. */
export async function fetchState(s: Session): Promise<{ allocations: UTxO[]; streams: UTxO[] }> {
  const [allocations, streams] = await Promise.all([
    s.provider.fetchAddressUTxOs(s.contract.allocationAddress),
    s.provider.fetchAddressUTxOs(s.contract.streamAddress),
  ]);
  return { allocations, streams };
}

/**
 * Sign with the wallet and submit through the provider. `included` settles
 * once the transaction is in a block (rejects on timeout or a failed script).
 */
export async function signAndSubmit(built: {
  sign(): Promise<unknown>;
  submit(): Promise<unknown>;
  awaitInclusion(options?: { timeoutMs?: number }): Promise<unknown>;
  txHash: string;
}): Promise<{ hash: string; included: Promise<unknown> }> {
  await built.sign();
  await built.submit();
  return { hash: built.txHash, included: built.awaitInclusion({ timeoutMs: 10 * 60_000 }) };
}

/** A readable message from a CIP-30 error (`{ code, info }`), a Mesh error or anything else. */
export function errorMessage(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  // Mesh wraps the provider's or the wallet's error in `cause`: that is where
  // the ledger's reason is.
  for (let depth = 0; cur !== undefined && cur !== null && depth < 4; depth++) {
    parts.push(describe(cur));
    cur = (cur as { cause?: unknown }).cause;
  }
  return [...new Set(parts.filter(Boolean))].join(" ← ");
}

function describe(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object") {
    const { info, code, message, data } = e as Record<string, unknown>;
    if (typeof info === "string") return code !== undefined ? `${info} (code ${code})` : info;
    if (typeof message === "string") return message;
    if (data !== undefined) return describe(data);
    try {
      return JSON.stringify(e).slice(0, 600);
    } catch {
      /* fall through */
    }
  }
  return String(e);
}
