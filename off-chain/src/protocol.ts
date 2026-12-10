/**
 * Protocol fee configuration (spec/reward-allocation.md: parameters
 * `fee_address`, `fee_bps`; rule A6). The fee address and rate are applied to
 * `reward_allocation` as parameters, so they are part of its hash: another
 * address or rate is another script address. No Node-only dependencies.
 */

import { type VestedAsset } from "@contracts-library/meshjs";
import { type Data, mConStr0 } from "@meshsdk/core";

/** 0.25 % of each reward asset, charged on Claim only. */
export const FEE_BPS = 25;

/**
 * Where Claim fees go, per public network. A network without an entry has no
 * deployment: pass `fee` to `RewardAllocationContract` explicitly (devnet).
 */
export const FEE_ADDRESS: Partial<Record<string, string>> = {
  preprod:
    "addr_test1qry7xnwyjyycr2mxyal7dkup4z223amsytd6l3dpgthvudurf8duhaauwey7x7keanag0072lcc80y5d4xygrn8e6ewqv5zdqm",
};

/**
 * The fee on a local devnet: the preprod fee address (testnet addresses
 * encode the same on any network with id 0), so every wallet of the CLI sees
 * the same allocation script there.
 */
export const DEVNET_FEE = { address: FEE_ADDRESS.preprod!, bps: FEE_BPS };

export interface FeeConfig {
  /** Bech32 address receiving the fee output (`fee_address`). */
  address: string;
  /** Basis points of each reward asset (`fee_bps`). */
  bps: number;
}

/** The committed fee configuration of `network`, or undefined if it has none. */
export function feeConfigFor(network: unknown): FeeConfig | undefined {
  if (typeof network !== "string") return undefined;
  const address = FEE_ADDRESS[network];
  return address === undefined ? undefined : { address, bps: FEE_BPS };
}

/** Fee owed on one total: `floor(total * bps / 10_000)`, as on-chain `fee_of`. */
export function feeOf(total: bigint, bps: number): bigint {
  return (total * BigInt(bps)) / 10_000n;
}

/** The fee of each reward asset, zero fees dropped (A6: what the fee output must hold). */
export function feesOf(reward: VestedAsset[], bps: number): VestedAsset[] {
  return reward
    .map((a) => ({ ...a, total: feeOf(a.total, bps) }))
    .filter((a) => a.total > 0n);
}

/** An `OutputReference` as Data: `Constr 0 [tx_hash, output_index]` (the fee tag). */
export function outputReferenceToData(ref: { txHash: string; outputIndex: number }): Data {
  return mConStr0([ref.txHash, ref.outputIndex]);
}
