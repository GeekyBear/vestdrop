/**
 * Deployment record: both validators published as reference scripts on a
 * public network, and the addresses the protocol uses there. Written to the
 * root `deployed.json` by `cli.ts deploy`. No Node-only dependencies.
 */

import { vestingScript } from "@contracts-library/meshjs";
import {
  type NativeScript,
  output,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
} from "@meshsdk/core";

import { LANGUAGE_VERSION } from "./blueprint.js";

/**
 * Where reference scripts are parked: a native script valid only before slot
 * 0, so no transaction can ever spend them (and no coin selection picks them
 * up). Their min-ada stays locked for good.
 */
export const REFERENCE_LOCK: NativeScript = { type: "before", slot: "0" };

export interface ReferenceScript {
  /** Hash of the script (its payment credential). */
  hash: string;
  /** The UTxO holding it as a reference script, `txHash#index`. */
  ref: string;
}

export interface Deployment {
  network: string;
  deployedAt: string;
  /** Unspendable address holding the reference scripts. */
  referenceLockAddress: string;
  validators: {
    /** `reward_allocation` applied to the `linear_vesting` hash and the protocol fee. */
    reward_allocation: ReferenceScript & {
      address: string;
      parameters: { vesting_script: string; fee_address: string; fee_bps: number };
    };
    /** ContractsLibrary `linear_vesting`, unmodified. */
    linear_vesting: ReferenceScript & { address: string };
  };
  /** The protocol mints no tokens. */
  policyIds: string[];
}

/** One output per validator at `lockAddress`, each carrying the script as a reference script. */
export function referenceScriptParts(allocation: PlutusScript, lockAddress: string): PartEntry[] {
  return [
    output({ address: lockAddress, value: {}, scriptRef: allocation, label: "reward_allocation" }),
    output({ address: lockAddress, value: {}, scriptRef: vestingScript(), label: "linear_vesting" }),
  ];
}

export const scriptHash = (s: PlutusScript): string => resolveScriptHash(s.code, LANGUAGE_VERSION);
