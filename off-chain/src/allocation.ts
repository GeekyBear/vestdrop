/**
 * Off-chain bindings for `reward_allocation` (spec/reward-allocation.md).
 *
 * A funder locks one allocation UTxO per beneficiary (Fund). The beneficiary
 * turns it into a ContractsLibrary linear vesting stream (Claim); the funder
 * recovers it after `claimDeadline` if it was not claimed (Reclaim). The
 * stream is then claimed or cancelled with `claimParts` / `cancelParts` from
 * `@contracts-library/meshjs`.
 *
 * The reward is a bundle of assets (ada and/or native tokens). A Claim also
 * pays the protocol fee (`fee.bps` of each reward asset) to `fee.address`,
 * tagged with the allocation's output reference (A6). Fund locks the reward,
 * the fee and a lovelace deposit that pads the stream and fee outputs to
 * min-ada at claim time.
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
  assertValidBundle,
  authorizationParts,
  cancelParts,
  claimParts,
  requiredRemainder,
  type Credential,
  addressToData,
  credentialToData,
  type ScriptAuthorizer,
  slotStart,
  type VestedAsset,
  vestedAssetToData,
  type VestingDatum,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  getOutputMinLovelace,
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
  type ValueInput,
} from "@meshsdk/core";

import {
  type Blueprint,
  bundledBlueprint,
  findValidator,
  LANGUAGE_VERSION,
} from "./blueprint.js";
import { type FeeConfig, feeConfigFor, feesOf, outputReferenceToData } from "./protocol.js";

export type { Credential, FeeConfig, ScriptAuthorizer, VestedAsset };

/** Hash of the ContractsLibrary linear vesting validator (spec: parameter). */
export const VESTING_SCRIPT_HASH =
  "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";

/**
 * Lovelace per byte of a UTxO (`coinsPerUTxOByte`) used to size min-ada when
 * none is given: the value on preview, preprod, mainnet and Yaci DevKit.
 */
export const DEFAULT_COINS_PER_UTXO_SIZE = 4310;

/** Off-chain mirror of the on-chain `AllocationDatum`. */
export interface AllocationDatum {
  /** Hex. Groups allocations of one campaign; not checked on-chain. */
  campaignId: string;
  /** Reclaims after the deadline; becomes the stream's `locker`. */
  funder: Credential;
  /** Claims; becomes the stream's `beneficiary`. */
  beneficiary: Credential;
  /**
   * Reward bundle, vested together: strictly ascending by
   * `(policyId, assetName)` (ada is `("", "")`), every `total > 0` (A4).
   * See `sortVestingBundle`.
   */
  reward: VestedAsset[];
  /** `endTime - startTime` of the stream, ms. */
  vestingDuration: number;
  /** `recoveryTime - endTime` of the stream, ms. */
  recoveryGrace: number;
  /** Last moment a claim may be valid, ms. */
  claimDeadline: number;
}

// ------------------------------------------------------------ encoding --

/** `AllocationDatum` as Data: `Constr 0 [campaign_id, funder, beneficiary, reward, vesting_duration, recovery_grace, claim_deadline]`. */
export function allocationDatumToData(d: AllocationDatum): Data {
  return mConStr0([
    d.campaignId,
    credentialToData(d.funder),
    credentialToData(d.beneficiary),
    d.reward.map(vestedAssetToData),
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

function bundleFromJson(d: JsonData, what: string): VestedAsset[] {
  if (!("list" in d)) throw new Error(`Not ${what}: expected a list`);
  return d.list.map((a) => {
    const [policy, name, total] = constrOf(a, 3, "a VestedAsset");
    return {
      policyId: bytesOf(policy!, "policy"),
      assetName: bytesOf(name!, "name"),
      total: intOf(total!, "total"),
    };
  });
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
  const [campaign, funder, beneficiary, reward, duration, grace, deadline] =
    constrOf(d, 7, "an AllocationDatum");
  return {
    campaignId: bytesOf(campaign!, "campaign_id"),
    funder: credentialFromJson(funder!),
    beneficiary: credentialFromJson(beneficiary!),
    reward: bundleFromJson(reward!, "reward"),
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
  return {
    beneficiary: credentialFromJson(beneficiary!),
    locker: credentialFromJson(locker!),
    vesting: bundleFromJson(vesting!, "vesting"),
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
 * `reward_allocation` applied to its three parameters (the vesting script
 * hash, the fee address and the fee rate), in the form Mesh expects. Throws
 * when the blueprint's `linear_vesting` does not hash to the one
 * `@contracts-library/meshjs` targets: streams would go to an address no
 * vesting builder can spend.
 */
export function allocationScript(
  blueprint: Blueprint,
  fee: FeeConfig,
  vestingHash: string = VESTING_SCRIPT_HASH,
): PlutusScript {
  assertValidFee(fee);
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
    code: applyParamsToScript(getRewardAllocationValidator(blueprint), [
      vestingHash,
      addressToData(fee.address),
      fee.bps,
    ]),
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
    vesting: d.reward,
    startTime,
    endTime,
    recoveryTime: endTime + d.recoveryGrace,
  };
}

// ---------------------------------------------------------- validation --

const HASH = /^[0-9a-f]{56}$/;
const HEX = /^([0-9a-f]{2})*$/;

/** Throws unless `fee` is a usable fee configuration. */
export function assertValidFee(fee: FeeConfig): void {
  if (!Number.isSafeInteger(fee.bps) || fee.bps < 0 || fee.bps > 10_000) {
    throw new Error("fee.bps must be an integer between 0 and 10000");
  }
  addressToData(fee.address); // throws on an address without a payment credential
}

/**
 * Throws unless `reward` is a bundle A4 accepts: non-empty, strictly ascending
 * by `(policyId, assetName)` with ada as `("", "")`, every total > 0.
 */
export function assertValidReward(reward: VestedAsset[]): void {
  if (reward.length === 0) throw new Error("reward must hold at least one asset");
  for (const a of reward) {
    const ada = a.policyId === "" && a.assetName === "";
    if (!ada && !HASH.test(a.policyId)) throw new Error(`Bad policy id "${a.policyId}"`);
    if (!HEX.test(a.assetName) || a.assetName.length > 64) {
      throw new Error(`Bad asset name "${a.assetName}": up to 32 bytes of hex`);
    }
    if (a.total <= 0n) throw new Error("Every reward total must be > 0");
  }
  assertValidBundle(reward);
}

/**
 * Throws unless `d` can be funded: the checks the spec puts on the Fund
 * builder, since Fund runs no script. `now` is the current time (ms).
 */
export function assertValidAllocation(d: AllocationDatum, now: number): void {
  if (!HEX.test(d.campaignId)) throw new Error("campaignId must be hex");
  for (const [name, c] of [
    ["funder", d.funder],
    ["beneficiary", d.beneficiary],
  ] as const) {
    if (!HASH.test(c.hash)) throw new Error(`${name} hash must be 28 bytes of hex`);
  }
  assertValidReward(d.reward);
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

// ----------------------------------------------------- values and min-ada --

const unitOf = (a: VestedAsset): string =>
  a.policyId === "" && a.assetName === "" ? "lovelace" : a.policyId + a.assetName;

/** Lovelace in a bundle (its `("", "")` entry), 0 when it has none. */
export function lovelaceIn(bundle: VestedAsset[]): bigint {
  return bundle.find((a) => a.policyId === "" && a.assetName === "")?.total ?? 0n;
}

/** Sum of bundles, by asset, as a Mesh value (`{ lovelace, [unit]: qty }`). */
export function bundleValue(...bundles: VestedAsset[][]): Record<string, bigint> {
  const value: Record<string, bigint> = {};
  for (const a of bundles.flat()) value[unitOf(a)] = (value[unitOf(a)] ?? 0n) + a.total;
  return value;
}

/**
 * The least lovelace an output at `address` holding `bundle` (lovelace
 * included) and an inline `datum` needs, at `coinsPerUtxoSize`.
 */
export function minLovelaceFor(
  address: string,
  bundle: Record<string, bigint>,
  datum: Data,
  coinsPerUtxoSize: number = DEFAULT_COINS_PER_UTXO_SIZE,
): bigint {
  const amount = Object.entries({ lovelace: 0n, ...bundle }).map(([unit, q]) => ({
    unit,
    quantity: q.toString(),
  }));
  return getOutputMinLovelace(
    { address, amount, datum: { type: "Inline", data: { type: "Mesh", content: datum } } },
    coinsPerUtxoSize,
  );
}

/** `bundle` with its lovelace raised to the output's min-ada when below it. */
function padded(
  address: string,
  bundle: Record<string, bigint>,
  datum: Data,
  coinsPerUtxoSize?: number,
): Record<string, bigint> {
  const lovelace = bundle.lovelace ?? 0n;
  const min = minLovelaceFor(address, bundle, datum, coinsPerUtxoSize);
  return { ...bundle, lovelace: lovelace > min ? lovelace : min };
}

/**
 * The lovelace the continuing stream output of a vesting Claim at
 * `validFrom` needs (min-ada of the remaining bundle, its datum and address).
 * `claimParts` defaults to 1.5 ada, too little for a stream holding a token
 * and no ada: such a Withdraw would be refused (OUTPUT_BELOW_MIN_COIN).
 */
export function continuationMinLovelace(
  address: string,
  datum: VestingDatum,
  validFrom: number,
  coinsPerUtxoSize?: number,
): bigint {
  return minLovelaceFor(
    address,
    bundleValue(requiredRemainder(datum, validFrom)),
    vestingDatumToData(datum),
    coinsPerUtxoSize,
  );
}

/** The stream output a claim of `d` creates at `streamAddress`, starting at `startTime`. */
function streamOutputValue(
  d: AllocationDatum,
  streamAddress: string,
  startTime: number,
  coinsPerUtxoSize?: number,
): Record<string, bigint> {
  return padded(
    streamAddress,
    bundleValue(d.reward),
    vestingDatumToData(streamDatumFor(d, startTime)),
    coinsPerUtxoSize,
  );
}

/** The fee output a claim of the allocation at `ref` creates, or undefined when no fee is due. */
function feeOutputValue(
  d: AllocationDatum,
  fee: FeeConfig,
  ref: { txHash: string; outputIndex: number },
  coinsPerUtxoSize?: number,
): Record<string, bigint> | undefined {
  const fees = feesOf(d.reward, fee.bps);
  if (fees.length === 0) return undefined;
  return padded(fee.address, bundleValue(fees), outputReferenceToData(ref), coinsPerUtxoSize);
}

/**
 * Lovelace the funder adds to an allocation so the claim can pad the stream
 * and fee outputs to min-ada (spec: Deposit). Sized for the largest datum a
 * claim can produce (stream starting at `claimDeadline`, a 3-byte output
 * index in the fee tag). What a claim does not need goes to the beneficiary
 * as change; a reclaim returns it to the funder.
 */
export function depositFor(
  d: AllocationDatum,
  fee: FeeConfig,
  coinsPerUtxoSize?: number,
): bigint {
  const streamAddress = vestingScriptAddress(0); // the length is the same on every network
  const stream = streamOutputValue(d, streamAddress, d.claimDeadline, coinsPerUtxoSize);
  let deposit = stream.lovelace! - lovelaceIn(d.reward);
  const feeValue = feeOutputValue(d, fee, { txHash: "00".repeat(32), outputIndex: 65_535 }, coinsPerUtxoSize);
  if (feeValue !== undefined) deposit += feeValue.lovelace! - lovelaceIn(feesOf(d.reward, fee.bps));
  return deposit;
}

/** What a Fund locks for `d`: the reward, its fees and the deposit (at least the allocation's own min-ada). */
export function allocationValue(
  d: AllocationDatum,
  fee: FeeConfig,
  allocationAddress: string,
  coinsPerUtxoSize?: number,
): Record<string, bigint> {
  const value = bundleValue(d.reward, feesOf(d.reward, fee.bps));
  value.lovelace = (value.lovelace ?? 0n) + depositFor(d, fee, coinsPerUtxoSize);
  return padded(allocationAddress, value, allocationDatumToData(d), coinsPerUtxoSize);
}

// --------------------------------------------------------- part builders --

export interface FundParams {
  /** One allocation per beneficiary. */
  allocations: AllocationDatum[];
  /** The allocation script address (see `RewardAllocationContract`). */
  allocationAddress: string;
  /** The fee the allocation script was applied to. */
  fee: FeeConfig;
  /** Current time, ms. */
  now: number;
  coinsPerUtxoSize?: number;
}

/**
 * Fund: one output per allocation with an inline datum, holding the reward,
 * its fee and the deposit (`allocationValue`).
 */
export function fundParts(p: FundParams): PartEntry[] {
  if (p.allocations.length === 0) throw new Error("Nothing to fund");
  return p.allocations.map((d, i) => {
    assertValidAllocation(d, p.now);
    return output({
      address: p.allocationAddress,
      value: allocationValue(d, p.fee, p.allocationAddress, p.coinsPerUtxoSize) as ValueInput,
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
  /** The fee the allocation script was applied to. */
  fee: FeeConfig;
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
  coinsPerUtxoSize?: number;
}

/**
 * Claim: spend one allocation, create its stream starting at `until` and pay
 * the fee, tagged with the allocation's output reference (A6). Both outputs
 * are padded to min-ada; the rest of the deposit is the beneficiary's change.
 * A2 allows a single allocation per transaction.
 */
export function claimAllocationParts(p: ClaimAllocationParams): PartEntry[] {
  const d = p.datum;
  if (p.until > d.claimDeadline) {
    throw new Error("The claim's upper bound is after claimDeadline");
  }
  try {
    assertValidReward(d.reward);
  } catch {
    throw new Error("This allocation can never be claimed (A4): reclaim it instead");
  }
  if (d.vestingDuration <= 0 || d.recoveryGrace <= 0) {
    throw new Error("This allocation can never be claimed (A4): reclaim it instead");
  }
  const ref = p.allocationUtxo.input;
  const feeValue = feeOutputValue(d, p.fee, ref, p.coinsPerUtxoSize);
  return [
    spend.plutus({
      utxo: p.allocationUtxo,
      script: p.script,
      redeemer: { data: claimAllocationRedeemer() },
      label: "allocation",
    }),
    output({
      address: p.streamAddress,
      value: streamOutputValue(d, p.streamAddress, p.until, p.coinsPerUtxoSize) as ValueInput,
      datum: { type: "inline", data: vestingDatumToData(streamDatumFor(d, p.until)) },
      label: "stream",
    }),
    ...(feeValue === undefined
      ? []
      : [
          output({
            address: p.fee.address,
            value: feeValue as ValueInput,
            datum: { type: "inline", data: outputReferenceToData(ref) },
            label: "fee",
          }),
        ]),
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
  /**
   * The protocol fee the script is applied to. Defaults to the committed one
   * for `network` (`FEE_ADDRESS`, `FEE_BPS` in protocol.ts); required on a
   * network without one, such as a devnet.
   */
  fee?: FeeConfig;
}

export class RewardAllocationContract {
  readonly script: PlutusScript;
  readonly fee: FeeConfig;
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
    const fee = input.fee ?? feeConfigFor(input.network);
    if (fee === undefined) {
      throw new Error(
        "No protocol fee is configured for this network: pass `fee` ({ address, bps }).",
      );
    }
    this.fee = fee;
    this.script = allocationScript(blueprint, fee);
    this.allocationAddress = this.builder.scriptAddress(this.script);
    this.streamAddress = this.builder.scriptAddress(vestingScript());
  }

  /** The start of the slot containing `time` on this network. */
  slotStart(time: number): number {
    return slotStart(this.builder, time);
  }

  /** What a Fund locks for `d` here: reward, fee and deposit (see `allocationValue`). */
  allocationValue(d: AllocationDatum): Record<string, bigint> {
    return allocationValue(d, this.fee, this.allocationAddress);
  }

  /**
   * Lock one allocation per datum. Unsigned: `sign()` then `submit()`.
   * Refuses script funders or beneficiaries whose reward account is not
   * registered (see `unregisteredScriptAuthorizers`), unless
   * `allowUnregisteredAuthorizers` is set.
   */
  fund = async (
    allocations: AllocationDatum[],
    options: { now?: number; allowUnregisteredAuthorizers?: boolean } = {},
  ): Promise<BuiltTx> => {
    const parts = fundParts({
      allocations,
      allocationAddress: this.allocationAddress,
      fee: this.fee,
      now: options.now ?? Date.now(),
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
        fee: this.fee,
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
      claimParts({
        vestingUtxo: streamUtxo,
        datum,
        validFrom,
        authorizer: options.authorizer,
        minUtxoLovelace: continuationMinLovelace(streamUtxo.output.address, datum, validFrom),
      }),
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
