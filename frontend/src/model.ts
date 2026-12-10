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

export const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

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

/** Decode every UTxO at the shared vesting address that holds a single-ada stream. */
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

const unitOf = (a: VestedAsset): string =>
  a.policyId === "" && a.assetName === "" ? "lovelace" : a.policyId + a.assetName;

export const quantityOf = (utxo: UTxO, a: VestedAsset): bigint =>
  BigInt(utxo.output.amount.find((x) => x.unit === unitOf(a))?.quantity ?? "0");

/**
 * An allocation that holds less than its reward of some asset needs the
 * claimer to top it up (spec: threat model). The fee and min-ada deposit are
 * not checked here.
 */
export const isUnderfunded = (a: Allocation): boolean =>
  a.datum.reward.some((r) => quantityOf(a.utxo, r) < r.total);

/** A reward bundle for display: ada in ₳, tokens as quantity and name. */
export function formatReward(reward: VestedAsset[]): string {
  return reward
    .map((a) => {
      if (unitOf(a) === "lovelace") return `${formatAda(a.total)} ₳`;
      const name = hexToUtf8(a.assetName);
      // hexToUtf8 hands back the hex when the bytes are not UTF-8.
      const printable = name !== "" && name !== a.assetName && /^[\x20-\x7e]+$/.test(name);
      return `${a.total} ${printable ? name : `${a.policyId.slice(0, 8)}…${a.assetName.slice(0, 8)}`}`;
    })
    .join(" + ");
}

export interface StreamProgress {
  /** Ada total the schedule protects. */
  total: bigint;
  /** Vested so far, by `now`. */
  vested: bigint;
  /** Already withdrawn by the beneficiary. */
  withdrawn: bigint;
  /** What a vesting Claim at `now` would pay out. */
  claimable: bigint;
  /** Lovelace in the UTxO. */
  locked: bigint;
  /** 0..1 */
  fraction: number;
  canCancel: boolean;
}

/** The ada entry of a stream's bundle (the reward_allocation streams have only that one). */
export function adaTotal(d: VestingDatum): bigint {
  return d.vesting.find((a) => a.policyId === "" && a.assetName === "")?.total ?? 0n;
}

export function streamProgress(s: Stream, now: number): StreamProgress {
  const total = adaTotal(s.datum);
  const vested = vestedQuantity(total, s.datum.startTime, s.datum.endTime, now);
  const locked = lovelaceOf(s.utxo);
  // The continuation must keep `total - vested`; anything above is withdrawable.
  const remainder = total - vested;
  const claimable = locked > remainder ? locked - remainder : 0n;
  const withdrawn = total > locked ? total - locked : 0n;
  const span = s.datum.endTime - s.datum.startTime;
  const fraction = span <= 0 ? 1 : Math.min(1, Math.max(0, (now - s.datum.startTime) / span));
  return {
    total,
    vested,
    withdrawn,
    claimable,
    locked,
    fraction,
    canCancel: now >= s.datum.recoveryTime,
  };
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

/**
 * One `<address> <ada>` per line (spaces, tabs or commas between them). Blank
 * lines and `#` comments are skipped. Returns lovelace amounts.
 */
export function parseBeneficiaries(text: string): { address: string; amount: bigint }[] {
  const rows: { address: string; amount: bigint }[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) return;
    const [address, ada, ...extra] = line.split(/[\s,;]+/);
    if (!address || !ada || extra.length > 0) {
      throw new Error(`Line ${i + 1}: expected "<address> <ada>"`);
    }
    try {
      rows.push({ address, amount: parseAda(ada) });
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
