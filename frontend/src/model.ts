// Pure view logic: which allocations and streams concern a wallet, and what
// can be done with them now. No wallet, provider or DOM here, so it is tested
// in Node (model.test.ts).

import { ADA, type VestingDatum, vestedQuantity } from "@contracts-library/meshjs";
import type { UTxO } from "@meshsdk/core";
import {
  type AllocationDatum,
  allocationDatumOf,
  type Credential,
  type VestedAsset,
  vestingDatumOf,
} from "vestdrop-off-chain";

export interface Allocation {
  utxo: UTxO;
  datum: AllocationDatum;
}

export interface Stream {
  utxo: UTxO;
  datum: VestingDatum;
}

export const sameCredential = (a: Credential, b: Credential): boolean =>
  a.kind === b.kind && a.hash === b.hash;

export const refOf = (utxo: UTxO): string => `${utxo.input.txHash}#${utxo.input.outputIndex}`;

/** Decode every UTxO that holds an allocation datum; skip the rest (anyone can send junk there). */
export function decodeAllocations(utxos: UTxO[]): Allocation[] {
  const out: Allocation[] = [];
  for (const utxo of utxos) {
    try {
      out.push({ utxo, datum: allocationDatumOf(utxo) });
    } catch {
      // Not an allocation: no inline datum or another shape.
    }
  }
  return out;
}

/** Decode every UTxO at the shared vesting address that holds a VestingDatum. */
export function decodeStreams(utxos: UTxO[]): Stream[] {
  const out: Stream[] = [];
  for (const utxo of utxos) {
    try {
      const datum = vestingDatumOf(utxo);
      out.push({ utxo, datum });
    } catch {
      // Not a VestingDatum.
    }
  }
  return out;
}

const byTime = <T extends { utxo: UTxO }>(key: (x: T) => number) => (a: T, b: T) =>
  key(a) - key(b) || refOf(a.utxo).localeCompare(refOf(b.utxo));

export interface WalletView {
  /** Allocations this wallet may claim. */
  toClaim: Allocation[];
  /** Allocations this wallet funded. */
  funded: Allocation[];
  /** Streams paying this wallet. */
  receiving: Stream[];
  /** Streams this wallet may recover after `recoveryTime`. */
  locked: Stream[];
}

export function walletView(
  allocations: Allocation[],
  streams: Stream[],
  me: Credential,
): WalletView {
  const deadline = byTime<Allocation>((a) => a.datum.claimDeadline);
  const end = byTime<Stream>((s) => s.datum.endTime);
  return {
    toClaim: allocations.filter((a) => sameCredential(a.datum.beneficiary, me)).sort(deadline),
    funded: allocations.filter((a) => sameCredential(a.datum.funder, me)).sort(deadline),
    receiving: streams.filter((s) => sameCredential(s.datum.beneficiary, me)).sort(end),
    locked: streams.filter((s) => sameCredential(s.datum.locker, me)).sort(end),
  };
}

// ------------------------------------------------------------- phases --

/**
 * `open`: claimable (a claim is valid strictly before `claimDeadline`).
 * `expired`: the funder may reclaim it.
 */
export type AllocationPhase = "open" | "expired";

export const allocationPhase = (d: AllocationDatum, now: number): AllocationPhase =>
  now < d.claimDeadline ? "open" : "expired";

// -------------------------------------------------------------- values --

/** A multi-asset value: Mesh unit (`lovelace` or policy id + asset name hex) → quantity. */
export type Value = Record<string, bigint>;

export const unitOf = (a: { policyId: string; assetName: string }): string =>
  a.policyId === "" && a.assetName === "" ? "lovelace" : a.policyId + a.assetName;

/** `lovelace` → ada; otherwise the first 56 hex digits are the policy id. */
export const assetOfUnit = (unit: string): { policyId: string; assetName: string } =>
  unit === "lovelace" ? { policyId: "", assetName: "" } : { policyId: unit.slice(0, 56), assetName: unit.slice(56) };

export const quantityOf = (utxo: UTxO, a: VestedAsset): bigint =>
  BigInt(utxo.output.amount.find((x) => x.unit === unitOf(a))?.quantity ?? "0");

/** Sum of Mesh asset lists (a UTxO's `amount`, a CIP-30 balance), zeros dropped. */
export function valueFrom(...lists: { unit: string; quantity: string }[][]): Value {
  const v: Value = {};
  for (const { unit, quantity } of lists.flat()) v[unit] = (v[unit] ?? 0n) + BigInt(quantity);
  return dropZeros(v);
}

export const valueOf = (utxo: UTxO): Value => valueFrom(utxo.output.amount);

export function addValues(...values: Value[]): Value {
  const v: Value = {};
  for (const x of values) for (const [unit, q] of Object.entries(x)) v[unit] = (v[unit] ?? 0n) + q;
  return dropZeros(v);
}

/** What `need` holds beyond `have`, per asset (empty when `have` covers it). */
export function shortfall(need: Value, have: Value): Value {
  const v: Value = {};
  for (const [unit, q] of Object.entries(need)) {
    const missing = q - (have[unit] ?? 0n);
    if (missing > 0n) v[unit] = missing;
  }
  return v;
}

const dropZeros = (v: Value): Value =>
  Object.fromEntries(Object.entries(v).filter(([, q]) => q !== 0n));

export const isEmpty = (v: Value): boolean => Object.keys(v).length === 0;

/** A token's display name: its asset name when printable, else a short policy…name. */
export function tokenName(policyId: string, assetName: string): string {
  const name = hexToUtf8(assetName);
  // hexToUtf8 hands back the hex when the bytes are not UTF-8.
  const printable = name !== "" && name !== assetName && /^[\x20-\x7e]+$/.test(name);
  return printable ? name : `${policyId.slice(0, 8)}…${assetName.slice(0, 8)}`;
}

/** "12.5 ₳" for lovelace, "1,000 REWARD" for a token. */
export function formatQuantity(unit: string, quantity: bigint): string {
  if (unit === "lovelace") return `${formatAda(quantity)} ₳`;
  const { policyId, assetName } = assetOfUnit(unit);
  return `${quantity.toLocaleString("en-US")} ${tokenName(policyId, assetName)}`;
}

/** Ada first, then tokens by unit; "0 ₳" when empty. */
export function formatValue(v: Value): string {
  const units = Object.keys(v).sort((a, b) =>
    a === "lovelace" ? -1 : b === "lovelace" ? 1 : a.localeCompare(b),
  );
  return units.length === 0 ? "0 ₳" : units.map((u) => formatQuantity(u, v[u]!)).join(" + ");
}

/** The tokens of a value (ada left out), ordered by display name. */
export function tokensOf(v: Value): { unit: string; policyId: string; assetName: string; quantity: bigint }[] {
  return Object.entries(v)
    .filter(([unit, q]) => unit !== "lovelace" && q > 0n)
    .map(([unit, quantity]) => ({ unit, ...assetOfUnit(unit), quantity }))
    .sort((a, b) => tokenName(a.policyId, a.assetName).localeCompare(tokenName(b.policyId, b.assetName)) || a.unit.localeCompare(b.unit));
}

/**
 * An allocation that holds less than its reward of some asset needs the
 * claimer to top it up (spec: threat model). The fee and min-ada deposit are
 * not checked here.
 */
export const isUnderfunded = (a: Allocation): boolean =>
  a.datum.reward.some((r) => quantityOf(a.utxo, r) < r.total);

/** A reward bundle for display: ada in ₳, tokens as quantity and name. */
export const formatReward = (reward: VestedAsset[]): string =>
  reward.map((a) => formatQuantity(unitOf(a), a.total)).join(" + ");

export interface AssetProgress {
  /** The bundle entry: what the schedule protects. */
  asset: VestedAsset;
  unit: string;
  /** Vested so far, by `now`. */
  vested: bigint;
  /** Already withdrawn by the beneficiary. */
  withdrawn: bigint;
  /** What a vesting Claim at `now` would pay out of this asset. */
  claimable: bigint;
  /** Held in the UTxO. */
  locked: bigint;
}

export interface StreamProgress {
  /** One entry per asset of the stream's bundle, in bundle order. */
  assets: AssetProgress[];
  /** Everything the UTxO holds (min-ada included). */
  held: Value;
  /** What a vesting Claim at `now` would pay out, by asset. */
  claimable: Value;
  /** Withdrawn so far, by asset. */
  withdrawn: Value;
  /** 0..1, by time. */
  fraction: number;
  canCancel: boolean;
}

export function streamProgress(s: Stream, now: number): StreamProgress {
  const assets = s.datum.vesting.map((asset): AssetProgress => {
    const vested = vestedQuantity(asset.total, s.datum.startTime, s.datum.endTime, now);
    const locked = quantityOf(s.utxo, asset);
    // The continuation must keep `total - vested`; anything above is withdrawable.
    const remainder = asset.total - vested;
    return {
      asset,
      unit: unitOf(asset),
      vested,
      withdrawn: asset.total > locked ? asset.total - locked : 0n,
      claimable: locked > remainder ? locked - remainder : 0n,
      locked,
    };
  });
  const by = (f: (a: AssetProgress) => bigint): Value =>
    dropZeros(Object.fromEntries(assets.map((a) => [a.unit, f(a)])));
  const span = s.datum.endTime - s.datum.startTime;
  return {
    assets,
    held: valueOf(s.utxo),
    claimable: by((a) => a.claimable),
    withdrawn: by((a) => a.withdrawn),
    fraction: span <= 0 ? 1 : Math.min(1, Math.max(0, (now - s.datum.startTime) / span)),
    canCancel: now >= s.datum.recoveryTime,
  };
}

// ---------------------------------------------------------------- fund --

export interface FundSummary {
  /** The rewards, summed over the allocations. */
  reward: Value;
  /** The fees charged when every allocation is claimed. */
  fee: Value;
  /** Lovelace locked on top of reward and fee: min-ada of the claim's outputs. */
  deposit: bigint;
  /** What the Fund locks in all (before the network fee). */
  total: Value;
}

/**
 * The value a Fund of `allocations` locks, split into reward, fee and
 * deposit. `lockValue` is what one allocation locks (the contract's
 * `allocationValue`), `feeOf` the fee of one total.
 */
export function fundSummary(
  allocations: AllocationDatum[],
  feeOf: (total: bigint) => bigint,
  lockValue: (d: AllocationDatum) => Value,
): FundSummary {
  const asValue = (rows: VestedAsset[]): Value =>
    addValues(...rows.map((a) => ({ [unitOf(a)]: a.total })));
  const reward = asValue(allocations.flatMap((d) => d.reward));
  const fee = asValue(allocations.flatMap((d) => d.reward.map((a) => ({ ...a, total: feeOf(a.total) }))));
  const total = addValues(...allocations.map(lockValue));
  const deposit = (total.lovelace ?? 0n) - (reward.lovelace ?? 0n) - (fee.lovelace ?? 0n);
  return { reward, fee, deposit, total };
}

// --------------------------------------------------------------- units --

/** "12.5" → 12_500_000n. At most 6 decimals; throws on anything else. */
export function parseAda(text: string): bigint {
  const t = text.trim();
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) throw new Error(`"${text}" is not an ada amount`);
  return BigInt(m[1]!) * ADA + BigInt((m[2] ?? "").padEnd(6, "0"));
}

/** 12_500_000n → "12.5" */
export function formatAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = abs / ADA;
  const frac = (abs % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

export const utf8ToHex = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

export function hexToUtf8(hex: string): string {
  if (!/^([0-9a-f]{2})*$/i.test(hex)) return hex;
  const bytes = new Uint8Array(hex.match(/../g)?.map((h) => parseInt(h, 16)) ?? []);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return hex;
  }
}

/** "1000" → 1000n: a whole, positive token quantity (no decimals: token metadata is not read). */
export function parseTokenQuantity(text: string): bigint {
  const t = text.trim();
  if (!/^\d+$/.test(t)) throw new Error(`"${text}" is not a whole token quantity`);
  return BigInt(t);
}

/**
 * One `<address> <amount>` per line (spaces, tabs or commas between them).
 * Blank lines and `#` comments are skipped. `parse` reads the amount: ada
 * into lovelace by default.
 */
export function parseBeneficiaries(
  text: string,
  parse: (amount: string) => bigint = parseAda,
): { address: string; amount: bigint }[] {
  const rows: { address: string; amount: bigint }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) return;
    const [address, amount, ...extra] = line.split(/[\s,;]+/);
    if (!address || !amount || extra.length > 0) {
      throw new Error(`Line ${i + 1}: expected "<address> <amount>"`);
    }
    try {
      rows.push({ address, amount: parse(amount) });
    } catch (e) {
      throw new Error(`Line ${i + 1}: ${(e as Error).message}`);
    }
  });
  return rows;
}

// ---------------------------------------------------------------- time --

const UNITS: [number, string][] = [
  [86_400_000, "d"],
  [3_600_000, "h"],
  [60_000, "min"],
  [1_000, "s"],
];

/** 90_000_000 → "1d 1h". Two largest units. */
export function formatDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const parts: string[] = [];
  let rest = ms;
  for (const [size, unit] of UNITS) {
    if (rest >= size) {
      parts.push(`${Math.floor(rest / size)}${unit}`);
      rest %= size;
    }
    if (parts.length === 2) break;
  }
  return parts.join(" ") || "<1s";
}

/** "in 3h 2min" / "5min ago" */
export const relative = (at: number, now: number): string =>
  at >= now ? `in ${formatDuration(at - now)}` : `${formatDuration(now - at)} ago`;
