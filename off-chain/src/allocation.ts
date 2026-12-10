/**
 * Off-chain bindings for `reward_allocation` (spec/reward-allocation.md).
 *
 * A funder locks one allocation UTxO per beneficiary (Fund). The beneficiary
 * turns it into a ContractsLibrary linear vesting stream (Claim); the funder
 * recovers it after `claimDeadline` if it was not claimed (Reclaim). The
 * stream is then claimed or cancelled with `claimParts` / `cancelParts` from
 * `@contracts-library/meshjs`.
 *
 * Pure part builders (`fundParts`, `claimAllocationParts`, `reclaimParts`)
 * return `PartEntry[]` for `TxBuilder.build(parts, { payer })`, like the
 * library's vesting builders. `RewardAllocationContract` wraps them with a
 * builder, a wallet and the chain clock. No Node-only dependencies: safe in a
 * browser bundle.
 *
 * Times are POSIX milliseconds. Hashes are hex.
 */

import {
  authorizationParts,
  cancelParts,
  claimParts,
  type Credential,
  credentialToData,
  type ScriptAuthorizer,
  slotStart,
  type VestingDatum,
  vestingDatumToData,
  vestingScript,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  type Blueprint,
  bundledBlueprint,
  findValidator,
  LANGUAGE_VERSION,
} from "./blueprint.js";

export type { Credential, ScriptAuthorizer };

/** Hash of the ContractsLibrary linear vesting validator (spec: parameter). */
export const VESTING_SCRIPT_HASH =
  "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";

/**
 * Default lower limit for `amount`, in lovelace: the stream output must hold
 * `amount` and at least its min-ada. The stream output (address + 6-field
 * inline datum) needs well under this at current protocol parameters.
 */
export const DEFAULT_MIN_AMOUNT = 2_000_000n;

/** Off-chain mirror of the on-chain `AllocationDatum`. */
export interface AllocationDatum {
  /** Hex. Groups allocations of one campaign; not checked on-chain. */
  campaignId: string;
  /** Reclaims after the deadline; becomes the stream's `locker`. */
  funder: Credential;
  /** Claims; becomes the stream's `beneficiary`. */
  beneficiary: Credential;
  /** Reward in lovelace. */
  amount: bigint;
  /** `endTime - startTime` of the stream, ms. */
  vestingDuration: number;
  /** `recoveryTime - endTime` of the stream, ms. */
  recoveryGrace: number;
  /** Last moment a claim may be valid, ms. */
  claimDeadline: number;
}

// ------------------------------------------------------------ encoding --

/** `AllocationDatum` as Data: `Constr 0 [campaign_id, funder, beneficiary, amount, vesting_duration, recovery_grace, claim_deadline]`. */
export function allocationDatumToData(d: AllocationDatum): Data {
  return mConStr0([
    d.campaignId,
    credentialToData(d.funder),
    credentialToData(d.beneficiary),
    d.amount,
    d.vestingDuration,
    d.recoveryGrace,
    d.claimDeadline,
  ]);
}

/** Redeemer `Claim` (Constr 0). */
export const claimAllocationRedeemer = (): Data => mConStr0([]);
/** Redeemer `Reclaim` (Constr 1). */
export const reclaimRedeemer = (): Data => mConStr1([]);

type JsonData =
  | { constructor: number | bigint; fields: JsonData[] }
  | { bytes: string }
  | { int: number | bigint }
  | { list: JsonData[] };

function constrOf(d: JsonData, arity: number, what: string): JsonData[] {
  if (!("fields" in d) || d.fields.length !== arity) {
    throw new Error(`Not ${what}: expected a constructor with ${arity} fields`);
  }
  return d.fields;
}

function bytesOf(d: JsonData, what: string): string {
  if (!("bytes" in d)) throw new Error(`Not ${what}: expected bytes`);
  return d.bytes;
}

function intOf(d: JsonData, what: string): bigint {
  if (!("int" in d)) throw new Error(`Not ${what}: expected an integer`);
  return BigInt(d.int);
}

function safeNumber(n: bigint, what: string): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error(`${what} is out of the safe integer range`);
  }
  return Number(n);
}

function credentialFromJson(d: JsonData): Credential {
  if (!("fields" in d)) throw new Error("Not a Credential");
  const [hash] = constrOf(d, 1, "a Credential");
  const tag = Number(d.constructor);
  if (tag !== 0 && tag !== 1) throw new Error("Not a Credential: bad constructor");
  return { kind: tag === 0 ? "key" : "script", hash: bytesOf(hash!, "a credential hash") };
}

/**
 * Decode an allocation datum from its CBOR hex (a UTxO's `plutusData`).
 * Throws when it is not an `AllocationDatum`.
 */
export function allocationDatumFromCbor(cbor: string): AllocationDatum {
  const d = deserializeDatum<JsonData>(cbor);
  if (!("fields" in d) || Number(d.constructor) !== 0) {
    throw new Error("Not an AllocationDatum: expected constructor 0");
  }
  const [campaign, funder, beneficiary, amount, duration, grace, deadline] =
    constrOf(d, 7, "an AllocationDatum");
  return {
    campaignId: bytesOf(campaign!, "campaign_id"),
    funder: credentialFromJson(funder!),
    beneficiary: credentialFromJson(beneficiary!),
    amount: intOf(amount!, "amount"),
    vestingDuration: safeNumber(intOf(duration!, "vesting_duration"), "vesting_duration"),
    recoveryGrace: safeNumber(intOf(grace!, "recovery_grace"), "recovery_grace"),
    claimDeadline: safeNumber(intOf(deadline!, "claim_deadline"), "claim_deadline"),
  };
}

/** The allocation datum held by `utxo`. Throws when it has none inline. */
export function allocationDatumOf(utxo: UTxO): AllocationDatum {
  const cbor = utxo.output.plutusData;
  if (cbor === undefined) {
    throw new Error(
      `UTxO ${utxo.input.txHash}#${utxo.input.outputIndex} has no inline datum`,
    );
  }
  return allocationDatumFromCbor(cbor);
}

/** Decode a ContractsLibrary `VestingDatum` from its CBOR hex. */
export function vestingDatumFromCbor(cbor: string): VestingDatum {
  const d = deserializeDatum<JsonData>(cbor);
  if (!("fields" in d) || Number(d.constructor) !== 0) {
    throw new Error("Not a VestingDatum: expected constructor 0");
  }
  const [beneficiary, locker, vesting, start, end, recovery] = constrOf(d, 6, "a VestingDatum");
  if (!("list" in vesting!)) throw new Error("Not a VestingDatum: expected a list");
  return {
    beneficiary: credentialFromJson(beneficiary!),
    locker: credentialFromJson(locker!),
    vesting: vesting.list.map((a) => {
      const [policy, name, total] = constrOf(a, 3, "a VestedAsset");
      return {
        policyId: bytesOf(policy!, "policy"),
        assetName: bytesOf(name!, "name"),
        total: intOf(total!, "total"),
      };
    }),
    startTime: safeNumber(intOf(start!, "start_time"), "start_time"),
    endTime: safeNumber(intOf(end!, "end_time"), "end_time"),
    recoveryTime: safeNumber(intOf(recovery!, "recovery_time"), "recovery_time"),
  };
}

/** The vesting datum held by `utxo`. Throws when it has none inline. */
export function vestingDatumOf(utxo: UTxO): VestingDatum {
  const cbor = utxo.output.plutusData;
  if (cbor === undefined) {
    throw new Error(
      `UTxO ${utxo.input.txHash}#${utxo.input.outputIndex} has no inline datum`,
    );
  }
  return vestingDatumFromCbor(cbor);
}

/** The key credential of a base or enterprise address (e.g. a wallet's). */
export function keyCredentialOf(address: string): Credential {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no key payment credential`);
  return { kind: "key", hash: pubKeyHash };
}

// ------------------------------------------------------------- scripts --

/** The unparameterized `reward_allocation` code from a blueprint. */
export function getRewardAllocationValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "reward_allocation.spend");
}

/** The `linear_vesting` hash in a blueprint, or undefined when absent. */
export function blueprintVestingHash(blueprint: Blueprint): string | undefined {
  const v = blueprint.validators.find((v) =>
    v.title.endsWith("linear_vesting.spend"),
  );
  return typeof v?.hash === "string" ? v.hash : undefined;
}

/**
 * `reward_allocation` applied to the vesting script hash, in the form Mesh
 * expects. Throws when the blueprint's `linear_vesting` does not hash to the
 * one `@contracts-library/meshjs` targets: streams would go to an address no
 * vesting builder can spend.
 */
export function allocationScript(
  blueprint: Blueprint,
  vestingHash: string = VESTING_SCRIPT_HASH,
): PlutusScript {
  const libraryHash = resolveScriptHash(vestingScript().code, LANGUAGE_VERSION);
  if (libraryHash !== vestingHash) {
    throw new Error(
      `@contracts-library/meshjs vesting hash ${libraryHash} differs from ${vestingHash}`,
    );
  }
  const inBlueprint = blueprintVestingHash(blueprint);
  if (inBlueprint !== undefined && inBlueprint !== vestingHash) {
    throw new Error(
      `Blueprint linear_vesting hash ${inBlueprint} differs from ${vestingHash}`,
    );
  }
  return {
    code: applyParamsToScript(getRewardAllocationValidator(blueprint), [vestingHash]),
    version: LANGUAGE_VERSION,
  };
}

/**
 * The stream a claim of `d` must create, starting at `startTime` (A5). The
 * claim builder sets `startTime` to the transaction's upper bound.
 */
export function streamDatumFor(d: AllocationDatum, startTime: number): VestingDatum {
  const endTime = startTime + d.vestingDuration;
  return {
    beneficiary: d.beneficiary,
    locker: d.funder,
    vesting: [{ policyId: "", assetName: "", total: d.amount }],
    startTime,
    endTime,
    recoveryTime: endTime + d.recoveryGrace,
  };
}

// ---------------------------------------------------------- validation --

const HASH = /^[0-9a-f]{56}$/;
const HEX = /^([0-9a-f]{2})*$/;

/**
 * Throws unless `d` can be funded: the checks the spec puts on the Fund
 * builder, since Fund runs no script. `now` is the current time (ms).
 */
export function assertValidAllocation(
  d: AllocationDatum,
  now: number,
  minAmount: bigint = DEFAULT_MIN_AMOUNT,
): void {
  if (!HEX.test(d.campaignId)) throw new Error("campaignId must be hex");
  for (const [name, c] of [
    ["funder", d.funder],
    ["beneficiary", d.beneficiary],
  ] as const) {
    if (!HASH.test(c.hash)) throw new Error(`${name} hash must be 28 bytes of hex`);
  }
  if (d.amount <= 0n) throw new Error("amount must be > 0");
  if (d.amount < minAmount) {
    throw new Error(
      `amount ${d.amount} is below ${minAmount} lovelace: the stream output could not hold it`,
    );
  }
  for (const [name, v] of [
    ["vestingDuration", d.vestingDuration],
    ["recoveryGrace", d.recoveryGrace],
    ["claimDeadline", d.claimDeadline],
  ] as const) {
    if (!Number.isSafeInteger(v)) throw new Error(`${name} must be an integer`);
  }
  if (d.vestingDuration <= 0) throw new Error("vestingDuration must be > 0");
  if (d.recoveryGrace <= 0) throw new Error("recoveryGrace must be > 0");
  if (d.claimDeadline <= now) throw new Error("claimDeadline must be in the future");
}

// ------------------------------------------------- script authorizers --

/** The distinct script hashes among the allocations' funders and beneficiaries. */
export function scriptAuthorizersOf(allocations: AllocationDatum[]): string[] {
  const hashes = new Set<string>();
  for (const d of allocations) {
    for (const c of [d.funder, d.beneficiary]) if (c.kind === "script") hashes.add(c.hash);
  }
  return [...hashes];
}

function isNotFound(e: unknown): boolean {
  if (typeof e === "object" && e !== null) {
    const { kind, status } = e as { kind?: unknown; status?: unknown };
    if (kind === "notFound" || status === 404) return true;
  }
  if (typeof e === "string") {
    try {
      return (JSON.parse(e) as { status?: unknown }).status === 404;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * The script authorizers of `allocations` whose stake (reward) account the
 * provider does not report as registered. A `Script` credential authorizes
 * only through a withdrawal from its reward account (withdraw-0), and the
 * ledger refuses withdrawals from an unregistered one: a script funder could
 * then never Reclaim nor Cancel the stream, a script beneficiary never Claim.
 * The script must also have a `withdraw` handler that approves; that cannot
 * be checked here. Other provider errors are thrown, not hidden.
 */
export async function unregisteredScriptAuthorizers(
  allocations: AllocationDatum[],
  fetcher: Pick<IFetcher, "fetchAccountInfo">,
  networkId: 0 | 1,
): Promise<string[]> {
  const missing: string[] = [];
  for (const hash of scriptAuthorizersOf(allocations)) {
    const rewardAddress = serializeRewardAddress(hash, true, networkId) as string;
    try {
      const info = await fetcher.fetchAccountInfo(rewardAddress);
      if (!info.active) missing.push(hash);
    } catch (e) {
      if (isNotFound(e)) missing.push(hash);
      else throw e;
    }
  }
  return missing;
}

// --------------------------------------------------------- part builders --

export interface FundParams {
  /** One allocation per beneficiary. */
  allocations: AllocationDatum[];
  /** The allocation script address (see `RewardAllocationContract`). */
  allocationAddress: string;
  /** Current time, ms. */
  now: number;
  minAmount?: bigint;
}

/** Fund: one output per allocation, holding exactly `amount`, inline datum. */
export function fundParts(p: FundParams): PartEntry[] {
  if (p.allocations.length === 0) throw new Error("Nothing to fund");
  return p.allocations.map((d, i) => {
    assertValidAllocation(d, p.now, p.minAmount);
    return output({
      address: p.allocationAddress,
      value: { lovelace: d.amount },
      datum: { type: "inline", data: allocationDatumToData(d) },
      label: `allocation${i}`,
    });
  });
}

export interface ClaimAllocationParams {
  /** The allocation UTxO. */
  allocationUtxo: UTxO;
  /** Its datum (`allocationDatumOf(allocationUtxo)`). */
  datum: AllocationDatum;
  script: PlutusScript;
  /** The vesting script address without stake credential. */
  streamAddress: string;
  /**
   * The transaction's upper bound, ms, already at a slot start (see
   * `slotStart`) so the script sees exactly this value. Becomes the stream's
   * `startTime`. Must be `<= claimDeadline`.
   */
  until: number;
  /** For a script beneficiary: how to invoke it (withdraw-0). */
  authorizer?: ScriptAuthorizer;
}

/**
 * Claim: spend one allocation and create its stream starting at `until`.
 * A2 allows a single allocation per transaction.
 */
export function claimAllocationParts(p: ClaimAllocationParams): PartEntry[] {
  const d = p.datum;
  if (p.until > d.claimDeadline) {
    throw new Error("The claim's upper bound is after claimDeadline");
  }
  if (d.amount <= 0n || d.vestingDuration <= 0 || d.recoveryGrace <= 0) {
    throw new Error("This allocation can never be claimed (A4): reclaim it instead");
  }
  return [
    spend.plutus({
      utxo: p.allocationUtxo,
      script: p.script,
      redeemer: { data: claimAllocationRedeemer() },
      label: "allocation",
    }),
    output({
      address: p.streamAddress,
      value: { lovelace: d.amount },
      datum: { type: "inline", data: vestingDatumToData(streamDatumFor(d, p.until)) },
      label: "stream",
    }),
    authorizationParts(d.beneficiary, p.authorizer),
    validity({ until: p.until }),
  ];
}

export interface ReclaimParams {
  /** Expired allocations with their datums; all from the same funder. */
  allocations: { utxo: UTxO; datum: AllocationDatum }[];
  script: PlutusScript;
  /** For a script funder: how to invoke it (withdraw-0). */
  authorizer?: ScriptAuthorizer;
}

/**
 * Reclaim: spend expired allocations; their value goes to the payer's change.
 * Valid from just after the latest `claimDeadline` among them (B2).
 */
export function reclaimParts(p: ReclaimParams): PartEntry[] {
  const [first, ...rest] = p.allocations;
  if (first === undefined) throw new Error("Nothing to reclaim");
  const funder = first.datum.funder;
  if (rest.some((a) => a.datum.funder.kind !== funder.kind || a.datum.funder.hash !== funder.hash)) {
    throw new Error("Reclaim allocations of one funder per transaction");
  }
  const deadline = Math.max(...p.allocations.map((a) => a.datum.claimDeadline));
  return [
    ...p.allocations.map((a, i) =>
      spend.plutus({
        utxo: a.utxo,
        script: p.script,
        redeemer: { data: reclaimRedeemer() },
        label: `allocation${i}`,
      }),
    ),
    authorizationParts(funder, p.authorizer),
    // `from` rounds up to a slot start, so the script's lower bound is > deadline.
    validity({ from: deadline + 1 }),
  ];
}

// -------------------------------------------------------------- contract --

export type AllocationProvider = IFetcher & ISubmitter;

/**
 * The latest time a transaction's lower bound may take, ms. The ledger checks
 * a lower bound against the slot of its chain tip, not the wall clock, and on
 * a public network the tip trails the clock by tens of seconds (a block every
 * ~20 s on average, plus indexer lag). So: the latest block's time when the
 * provider can report it, never later than `wallNow`; else `wallNow` minus
 * `fallbackLagMs`.
 */
export async function chainNow(
  provider: unknown,
  wallNow: number = Date.now(),
  fallbackLagMs = 60_000,
): Promise<number> {
  const latest = (provider as { fetchLatestBlock?: () => Promise<{ time: number }> })
    .fetchLatestBlock;
  if (typeof latest !== "function") return wallNow - fallbackLagMs;
  const block = await latest.call(provider);
  const tipMs = Number(block?.time) * 1000;
  if (!Number.isFinite(tipMs) || tipMs <= 0) {
    throw new Error("The provider returned no time for the latest block");
  }
  return Math.min(wallNow, tipMs);
}

/**
 * A safe `lagMs` for lower bounds on a public network. The tip `chainNow`
 * reads comes from the indexer, which can be ahead of the node that takes
 * submissions: on preview, Demeter's was seen 6 s ahead, and a vesting Claim
 * with its lower bound at the indexer's tip was refused
 * (OutsideValidityIntervalUTxO). A local devnet needs none.
 */
export const PUBLIC_NETWORK_LAG_MS = 30_000;

export interface RewardAllocationContractInput {
  /** Give a MeshWallet the same provider object (see contract.ts). */
  provider: AllocationProvider;
  network: NetworkInput;
  wallet: TxWallet;
  /** Defaults to the blueprint bundled at build time. */
  blueprint?: Blueprint;
}

export class RewardAllocationContract {
  readonly script: PlutusScript;
  readonly allocationAddress: string;
  /** Where streams go: the vesting script, no stake credential (A5). */
  readonly streamAddress: string;
  private readonly provider: AllocationProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;

  constructor(input: RewardAllocationContractInput) {
    const blueprint = input.blueprint ?? bundledBlueprint;
    if (blueprint === null || blueprint === undefined) {
      throw new Error(
        "No blueprint was bundled into this build. Build the on-chain component, " +
          "then the off-chain one, or pass `blueprint`.",
      );
    }
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.script = allocationScript(blueprint);
    this.allocationAddress = this.builder.scriptAddress(this.script);
    this.streamAddress = this.builder.scriptAddress(vestingScript());
  }

  /** The start of the slot containing `time` on this network. */
  slotStart(time: number): number {
    return slotStart(this.builder, time);
  }

  /**
   * Lock one allocation per datum. Unsigned: `sign()` then `submit()`.
   * Refuses script funders or beneficiaries whose reward account is not
   * registered (see `unregisteredScriptAuthorizers`), unless
   * `allowUnregisteredAuthorizers` is set.
   */
  fund = async (
    allocations: AllocationDatum[],
    options: { now?: number; minAmount?: bigint; allowUnregisteredAuthorizers?: boolean } = {},
  ): Promise<BuiltTx> => {
    const parts = fundParts({
      allocations,
      allocationAddress: this.allocationAddress,
      now: options.now ?? Date.now(),
      minAmount: options.minAmount,
    });
    if (!options.allowUnregisteredAuthorizers) {
      const networkId = this.allocationAddress.startsWith("addr_test") ? 0 : 1;
      const missing = await unregisteredScriptAuthorizers(allocations, this.provider, networkId);
      if (missing.length > 0) {
        throw new Error(
          `Script authorizer(s) without a registered stake account: ${missing.join(", ")}. ` +
            "They could never authorize a claim, reclaim or cancel (withdraw-0). Register " +
            "them first, or pass allowUnregisteredAuthorizers.",
        );
      }
    }
    return this.builder.build(parts, { payer: this.wallet });
  };

  /**
   * Turn `allocationUtxo` into a stream. The transaction is valid until
   * `min(now + ttlMs, claimDeadline)` rounded down to a slot start, and the
   * stream starts exactly there.
   */
  claim = async (
    allocationUtxo: UTxO,
    options: { now?: number; ttlMs?: number; authorizer?: ScriptAuthorizer } = {},
  ): Promise<{ tx: BuiltTx; stream: VestingDatum }> => {
    const datum = allocationDatumOf(allocationUtxo);
    const now = options.now ?? Date.now();
    const until = this.slotStart(
      Math.min(now + (options.ttlMs ?? 10 * 60_000), datum.claimDeadline),
    );
    if (until <= now) {
      throw new Error("The claim window is over: claimDeadline has passed");
    }
    const tx = await this.builder.build(
      claimAllocationParts({
        allocationUtxo,
        datum,
        script: this.script,
        streamAddress: this.streamAddress,
        until,
        authorizer: options.authorizer,
      }),
      { payer: this.wallet },
    );
    return { tx, stream: streamDatumFor(datum, until) };
  };

  /**
   * Recover expired allocations of one funder. Refused until `now` (default:
   * the chain tip's time, see `chainNow`) minus `lagMs` (default 0) is past
   * every `claimDeadline`.
   */
  reclaim = async (
    allocationUtxos: UTxO[],
    options: { now?: number; lagMs?: number; authorizer?: ScriptAuthorizer } = {},
  ): Promise<BuiltTx> => {
    const allocations = allocationUtxos.map((utxo) => ({
      utxo,
      datum: allocationDatumOf(utxo),
    }));
    const now = (options.now ?? (await chainNow(this.provider))) - (options.lagMs ?? 0);
    // `from: deadline + 1` rounds up to a slot start, which must not be
    // after the chain tip.
    const currentSlotStart = this.slotStart(now);
    const late = allocations.find((a) => a.datum.claimDeadline + 1 > currentSlotStart);
    if (late !== undefined) {
      throw new Error(
        `Allocation ${late.utxo.input.txHash}#${late.utxo.input.outputIndex} ` +
          "is still claimable: wait until after its claimDeadline",
      );
    }
    return this.builder.build(
      reclaimParts({ allocations, script: this.script, authorizer: options.authorizer }),
      { payer: this.wallet },
    );
  };

  /**
   * Vesting `Claim` on a stream: withdraw what has vested by the lower bound
   * (`claimParts` of ContractsLibrary). The lower bound is `now` (default: the
   * chain tip's time, see `chainNow`) minus `lagMs` (default 0), rounded down
   * to a slot start; vesting is computed there.
   */
  claimStream = async (
    streamUtxo: UTxO,
    options: { now?: number; lagMs?: number; authorizer?: ScriptAuthorizer } = {},
  ): Promise<BuiltTx> => {
    const datum = vestingDatumOf(streamUtxo);
    const validFrom = this.slotStart(
      (options.now ?? (await chainNow(this.provider))) - (options.lagMs ?? 0),
    );
    if (validFrom <= datum.startTime) {
      throw new Error("Nothing has vested yet: the stream has not started");
    }
    return this.builder.build(
      claimParts({ vestingUtxo: streamUtxo, datum, validFrom, authorizer: options.authorizer }),
      { payer: this.wallet },
    );
  };

  /**
   * Vesting `Cancel`: the locker (funder) recovers a stream after
   * `recoveryTime`. Lower bound as in `claimStream`.
   */
  cancelStream = async (
    streamUtxo: UTxO,
    options: { now?: number; lagMs?: number; authorizer?: ScriptAuthorizer } = {},
  ): Promise<BuiltTx> => {
    const datum = vestingDatumOf(streamUtxo);
    const validFrom = this.slotStart(
      (options.now ?? (await chainNow(this.provider))) - (options.lagMs ?? 0),
    );
    if (validFrom < datum.recoveryTime) {
      throw new Error("Cannot cancel before the stream's recoveryTime");
    }
    return this.builder.build(
      cancelParts({ vestingUtxo: streamUtxo, datum, validFrom, authorizer: options.authorizer }),
      { payer: this.wallet },
    );
  };

  /** The unspent allocation outputs created by transaction `txHash`. */
  allocationsOf = async (txHash: string): Promise<UTxO[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.allocationAddress);
    return utxos
      .filter((u) => u.input.txHash === txHash)
      .sort((a, b) => a.input.outputIndex - b.input.outputIndex);
  };

  /**
   * The stream output of a Claim (or vesting Claim) transaction. It may have
   * been spent since: the vesting address is shared by every stream, so it is
   * read from the transaction, not from the address.
   */
  streamOf = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.address === this.streamAddress);
  };
}
