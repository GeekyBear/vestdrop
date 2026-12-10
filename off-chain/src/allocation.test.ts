import {
  ADA,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  resolveScriptHash,
  serializeData,
  serializeRewardAddress,
  stringToHex,
  type UTxO,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type AllocationDatum,
  allocationDatumFromCbor,
  allocationValue,
  allocationDatumToData,
  allocationScript,
  assertValidAllocation,
  blueprintVestingHash,
  chainNow,
  claimAllocationParts,
  continuationMinLovelace,
  depositFor,
  fundParts,
  minLovelaceFor,
  reclaimParts,
  scriptAuthorizersOf,
  streamDatumFor,
  unregisteredScriptAuthorizers,
  VESTING_SCRIPT_HASH,
  vestingDatumFromCbor,
} from "./allocation.js";
import { bundledBlueprint, hasBundledBlueprint } from "./blueprint.js";
import {
  DEVNET_FEE,
  type FeeConfig,
  feeConfigFor,
  feeOf,
  feesOf,
  outputReferenceToData,
} from "./protocol.js";

// Offline tests: encoding, validation and the parts each builder emits. The
// devnet round-trip is in allocation.integration.test.ts.

const TOKEN_POLICY = "cc".repeat(28);
const TOKEN_NAME = stringToHex("REWARD");
const TOKEN_UNIT = TOKEN_POLICY + TOKEN_NAME;
const ada = (total: bigint) => ({ policyId: "", assetName: "", total });
const token = (total: bigint) => ({ policyId: TOKEN_POLICY, assetName: TOKEN_NAME, total });

/** The fee the unit tests apply: 25 bps to a key address. */
const FEE: FeeConfig = DEVNET_FEE;

/**
 * Shared vector. The same datum, stream and fee tag, and the same CBOR, are
 * asserted in on-chain/validators/reward_allocation.test.ak
 * (`vector_allocation_datum_cbor`, `vector_stream_datum_cbor`,
 * `vector_fee_tag_cbor`): if either side changes its encoding, both tests
 * break.
 */
const VECTOR: AllocationDatum = {
  campaignId: stringToHex("campaign-1"),
  funder: { kind: "key", hash: "f0".repeat(28) },
  beneficiary: { kind: "script", hash: "d0".repeat(28) },
  reward: [ada(10_000_000n), token(1_000_000n)],
  vestingDuration: 100_000,
  recoveryGrace: 50_000,
  claimDeadline: 1_000_000,
};
const VECTOR_START = 900_000;
const VECTOR_ALLOCATION_CBOR =
  "d8799f4a63616d706169676e2d31d8799f581cf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0ffd87a9f581cd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0ff9fd8799f40401a00989680ffd8799f581ccccccccccccccccccccccccccccccccccccccccccccccccccccccccc465245574152441a000f4240ffff1a000186a019c3501a000f4240ff";
const VECTOR_STREAM_CBOR =
  "d8799fd87a9f581cd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0ffd8799f581cf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0ff9fd8799f40401a00989680ffd8799f581ccccccccccccccccccccccccccccccccccccccccccccccccccccccccc465245574152441a000f4240ffff1a000dbba01a000f42401a00100590ff";
/** The fee output's inline datum: the allocation's OutputReference (`11…11#0`). */
const VECTOR_FEE_TAG_CBOR =
  "d8799f5820111111111111111111111111111111111111111111111111111111111111111100ff";

const NOW = 500_000;

function fakeUtxo(index: number, datum: AllocationDatum): UTxO {
  return {
    input: { txHash: "11".repeat(32), outputIndex: index },
    output: {
      address: vestingScriptAddress(0), // any valid script address
      amount: Object.entries(allocationValue(datum, FEE, vestingScriptAddress(0))).map(
        ([unit, q]) => ({ unit, quantity: q.toString() }),
      ),
      plutusData: serializeData(allocationDatumToData(datum)),
    },
  };
}

describe("allocation encoding", () => {
  it("matches the shared on-chain vector", () => {
    expect(serializeData(allocationDatumToData(VECTOR))).toBe(VECTOR_ALLOCATION_CBOR);
    expect(serializeData(vestingDatumToData(streamDatumFor(VECTOR, VECTOR_START)))).toBe(
      VECTOR_STREAM_CBOR,
    );
    expect(serializeData(outputReferenceToData({ txHash: "11".repeat(32), outputIndex: 0 }))).toBe(
      VECTOR_FEE_TAG_CBOR,
    );
  });

  it("decodes what it encodes", () => {
    expect(allocationDatumFromCbor(VECTOR_ALLOCATION_CBOR)).toEqual(VECTOR);
  });

  it("rejects a datum that is not an AllocationDatum", () => {
    const stream = serializeData(vestingDatumToData(streamDatumFor(VECTOR, 0)));
    expect(() => allocationDatumFromCbor(stream)).toThrow(/AllocationDatum/);
  });

  it("builds the stream the spec promises", () => {
    expect(streamDatumFor(VECTOR, VECTOR_START)).toEqual({
      beneficiary: VECTOR.beneficiary,
      locker: VECTOR.funder,
      vesting: [ada(10_000_000n), token(1_000_000n)],
      startTime: 900_000,
      endTime: 1_000_000,
      recoveryTime: 1_050_000,
    });
  });
});

describe("scripts", () => {
  it("the library targets the pinned vesting hash", () => {
    expect(resolveScriptHash(vestingScript().code, "V3")).toBe(VESTING_SCRIPT_HASH);
  });

  it.runIf(hasBundledBlueprint())("the blueprint's linear_vesting matches it", () => {
    expect(blueprintVestingHash(bundledBlueprint!)).toBe(VESTING_SCRIPT_HASH);
  });

  it.runIf(hasBundledBlueprint())("applies the vesting hash and the fee to reward_allocation", () => {
    const hash = resolveScriptHash(allocationScript(bundledBlueprint!, FEE).code, "V3");
    expect(hash).toMatch(/^[0-9a-f]{56}$/);
    // The fee is part of the script: another rate or address is another address.
    const other = (fee: FeeConfig) => resolveScriptHash(allocationScript(bundledBlueprint!, fee).code, "V3");
    expect(other({ ...FEE, bps: 0 })).not.toBe(hash);
    expect(other({ ...FEE, address: vestingScriptAddress(0) })).not.toBe(hash);
  });

  it.runIf(hasBundledBlueprint())("refuses a mismatched vesting hash", () => {
    expect(() => allocationScript(bundledBlueprint!, FEE, "00".repeat(28))).toThrow(/differs/);
  });

  it.runIf(hasBundledBlueprint())("refuses a bad fee", () => {
    expect(() => allocationScript(bundledBlueprint!, { ...FEE, bps: -1 })).toThrow(/bps/);
    expect(() => allocationScript(bundledBlueprint!, { ...FEE, bps: 2.5 })).toThrow(/bps/);
  });
});

describe("protocol fee", () => {
  it("is 25 bps of each asset, floored, as on-chain fee_of", () => {
    expect(feeOf(10_000_000n, 25)).toBe(25_000n);
    expect(feeOf(1_000_000n, 25)).toBe(2_500n);
    expect(feeOf(399n, 25)).toBe(0n);
    expect(feeOf(400n, 25)).toBe(1n);
  });

  it("drops assets whose fee rounds to zero", () => {
    expect(feesOf(VECTOR.reward, 25)).toEqual([ada(25_000n), token(2_500n)]);
    expect(feesOf([ada(10_000_000n), token(399n)], 25)).toEqual([ada(25_000n)]);
    expect(feesOf(VECTOR.reward, 0)).toEqual([]);
  });

  it("is committed for preprod only", () => {
    expect(feeConfigFor("preprod")).toEqual({ address: FEE.address, bps: 25 });
    expect(feeConfigFor("mainnet")).toBeUndefined();
    expect(feeConfigFor({ name: "devnet" })).toBeUndefined();
  });
});

describe("Fund", () => {
  const ok: AllocationDatum = { ...VECTOR, claimDeadline: NOW + 1 };
  const bad = (patch: Partial<AllocationDatum>) => () =>
    assertValidAllocation({ ...ok, ...patch }, NOW);

  it("accepts a valid allocation", () => {
    expect(() => assertValidAllocation(ok, NOW)).not.toThrow();
  });
  it("accepts a token-only reward", () =>
    expect(bad({ reward: [token(1n)] })).not.toThrow());
  it("rejects an empty reward", () => expect(bad({ reward: [] })).toThrow(/at least one/));
  it("rejects a zero total", () =>
    expect(bad({ reward: [ada(0n), token(1n)] })).toThrow(/> 0/));
  it("rejects an unsorted reward", () =>
    expect(bad({ reward: [token(1n), ada(ADA)] })).toThrow(/ascending/));
  it("rejects a duplicate asset", () =>
    expect(bad({ reward: [token(1n), token(2n)] })).toThrow(/ascending/));
  it("rejects a malformed policy id", () =>
    expect(bad({ reward: [{ policyId: "cc", assetName: "", total: 1n }] })).toThrow(/policy/));
  it("rejects vestingDuration <= 0", () =>
    expect(bad({ vestingDuration: 0 })).toThrow(/vestingDuration/));
  it("rejects recoveryGrace <= 0", () =>
    expect(bad({ recoveryGrace: 0 })).toThrow(/recoveryGrace/));
  it("rejects a past deadline", () =>
    expect(bad({ claimDeadline: NOW })).toThrow(/future/));
  it("rejects a non-integer time", () =>
    expect(bad({ vestingDuration: 1.5 })).toThrow(/integer/));
  it("rejects a malformed credential", () =>
    expect(bad({ funder: { kind: "key", hash: "ab" } })).toThrow(/funder/));

  it("locks the reward, the fee and a deposit, inline datum, one output each", () => {
    const second = { ...ok, reward: [ada(3n * ADA)] };
    const parts = fundParts({
      allocations: [ok, second],
      allocationAddress: vestingScriptAddress(0),
      fee: FEE,
      now: NOW,
    });
    expect(parts).toHaveLength(2);
    const deposit = depositFor(ok, FEE);
    expect(parts[0]).toMatchObject({
      kind: "output",
      output: {
        address: vestingScriptAddress(0),
        amount: {
          coin: (10_000_000n + 25_000n + deposit).toString(),
          multiasset: { [TOKEN_POLICY]: { [TOKEN_NAME]: "1002500" } },
        },
        plutus_data: {
          type: "DATA",
          value: { type: "CBOR", hex: serializeData(allocationDatumToData(ok)) },
        },
      },
    });
    expect(parts[1]).toMatchObject({
      output: { amount: { coin: (3n * ADA + 7_500n + depositFor(second, FEE)).toString() } },
    });
  });

  it("sizes the deposit to pad the fee output, and the stream when its ada is short", () => {
    // 10 ADA covers the stream's min-ada: only the fee output needs padding.
    const feeMin = minLovelaceFor(
      FEE.address,
      { lovelace: 25_000n, [TOKEN_UNIT]: 2_500n },
      outputReferenceToData({ txHash: "00".repeat(32), outputIndex: 65_535 }),
    );
    expect(depositFor(ok, FEE)).toBe(feeMin - 25_000n);
    // A token-only reward: the stream needs all of its min-ada from the deposit.
    const tokenOnly = { ...ok, reward: [token(1_000_000n)] };
    const streamMin = minLovelaceFor(
      vestingScriptAddress(0),
      { [TOKEN_UNIT]: 1_000_000n },
      vestingDatumToData(streamDatumFor(tokenOnly, tokenOnly.claimDeadline)),
    );
    expect(depositFor(tokenOnly, FEE)).toBeGreaterThan(streamMin);
    // No fee, ada covering the stream: no deposit.
    expect(depositFor(ok, { ...FEE, bps: 0 })).toBe(0n);
  });
});

describe("script authorizers", () => {
  const scriptFunder: AllocationDatum = {
    ...VECTOR,
    funder: { kind: "script", hash: "e0".repeat(28) },
  };
  // A fetcher that knows only the given reward accounts; unknown ones 404 the
  // way Mesh's Blockfrost provider reports it (a JSON string with the status).
  const fetcher = (active: Record<string, boolean>) => ({
    fetchAccountInfo: async (rewardAddress: string) => {
      if (!(rewardAddress in active)) throw JSON.stringify({ status: 404, data: {} });
      return { active: active[rewardAddress]!, balance: "0", rewards: "0", withdrawals: "0" };
    },
  });
  const rewardOf = (hash: string) => serializeRewardAddress(hash, true, 0) as string;

  it("lists each script credential once, keys excluded", () => {
    expect(scriptAuthorizersOf([VECTOR, scriptFunder, VECTOR]).sort()).toEqual([
      "d0".repeat(28),
      "e0".repeat(28),
    ]);
  });
  it("reports unknown and inactive reward accounts", async () => {
    const f = fetcher({ [rewardOf("d0".repeat(28))]: false });
    expect((await unregisteredScriptAuthorizers([scriptFunder], f, 0)).sort()).toEqual([
      "d0".repeat(28),
      "e0".repeat(28),
    ]);
  });
  it("accepts registered reward accounts", async () => {
    const f = fetcher({ [rewardOf("d0".repeat(28))]: true, [rewardOf("e0".repeat(28))]: true });
    expect(await unregisteredScriptAuthorizers([scriptFunder], f, 0)).toEqual([]);
  });
  it("does not hide other provider errors", async () => {
    const f = {
      fetchAccountInfo: async () => {
        throw JSON.stringify({ status: 500, data: {} });
      },
    };
    await expect(unregisteredScriptAuthorizers([VECTOR], f, 0)).rejects.toMatch(/500/);
  });
  it("asks nothing for key-only allocations", async () => {
    const f = fetcher({});
    expect(await unregisteredScriptAuthorizers([{ ...VECTOR, beneficiary: VECTOR.funder }], f, 0)).toEqual([]);
  });
});

describe("Claim parts", () => {
  const datum: AllocationDatum = { ...VECTOR, beneficiary: { kind: "key", hash: "b0".repeat(28) } };
  const base = {
    allocationUtxo: fakeUtxo(0, datum),
    datum,
    script: vestingScript(), // any script: parts are not built here
    fee: FEE,
    streamAddress: vestingScriptAddress(0),
    until: VECTOR_START,
  };

  it("spends the allocation, creates the stream at `until`, pays the fee, signs, bounds", () => {
    const parts = claimAllocationParts(base).flat();
    const kinds = parts.map((p) => (p as { kind: string }).kind);
    expect(kinds).toEqual(["spend", "output", "output", "guard", "validity"]);
    expect(parts[1]).toMatchObject({
      kind: "output",
      output: {
        address: vestingScriptAddress(0),
        amount: { coin: "10000000", multiasset: { [TOKEN_POLICY]: { [TOKEN_NAME]: "1000000" } } },
        plutus_data: {
          value: { hex: serializeData(vestingDatumToData(streamDatumFor(datum, VECTOR_START))) },
        },
      },
    });
    // A6: fees of both assets at the fee address, tagged with the allocation's ref.
    const feeOutput = (parts[2] as { output: { amount: { coin: string } } }).output;
    expect(parts[2]).toMatchObject({
      kind: "output",
      output: {
        address: FEE.address,
        amount: { multiasset: { [TOKEN_POLICY]: { [TOKEN_NAME]: "2500" } } },
        plutus_data: { value: { hex: VECTOR_FEE_TAG_CBOR } },
      },
    });
    expect(BigInt(feeOutput.amount.coin)).toBeGreaterThan(25_000n); // padded to min-ada
    expect(parts[4]).toMatchObject({ kind: "validity", until: VECTOR_START });
  });

  it("pads a token-only stream to min-ada", () => {
    const tokenOnly = { ...datum, reward: [token(1_000_000n)] };
    const parts = claimAllocationParts({ ...base, datum: tokenOnly, allocationUtxo: fakeUtxo(0, tokenOnly) }).flat();
    const coin = BigInt((parts[1] as { output: { amount: { coin: string } } }).output.amount.coin);
    expect(coin).toBeGreaterThan(ADA);
    // The deposit locked at Fund covers both paddings.
    const fee = BigInt((parts[2] as { output: { amount: { coin: string } } }).output.amount.coin);
    expect(coin + fee).toBeLessThanOrEqual(depositFor(tokenOnly, FEE));
  });

  it("adds no fee output when no fee is due", () => {
    const kinds = (fee: FeeConfig, d: AllocationDatum) =>
      claimAllocationParts({ ...base, fee, datum: d })
        .flat()
        .map((p) => (p as { kind: string }).kind);
    expect(kinds({ ...FEE, bps: 0 }, datum)).toEqual(["spend", "output", "guard", "validity"]);
    expect(kinds(FEE, { ...datum, reward: [token(399n)] })).toEqual(["spend", "output", "guard", "validity"]);
  });

  it("refuses an upper bound after the deadline", () => {
    expect(() => claimAllocationParts({ ...base, until: datum.claimDeadline + 1 })).toThrow(
      /claimDeadline/,
    );
  });

  it("refuses an allocation that fails A4", () => {
    const zero = { ...datum, recoveryGrace: 0 };
    expect(() => claimAllocationParts({ ...base, datum: zero })).toThrow(/A4/);
    const unsorted = { ...datum, reward: [token(1n), ada(ADA)] };
    expect(() => claimAllocationParts({ ...base, datum: unsorted })).toThrow(/A4/);
  });

  it("needs an authorizer for a script beneficiary", () => {
    expect(() => claimAllocationParts({ ...base, datum: VECTOR })).toThrow(/authoriz/);
  });
});

describe("Reclaim parts", () => {
  const datum: AllocationDatum = { ...VECTOR, funder: { kind: "key", hash: "f0".repeat(28) } };

  it("is valid from just after the latest deadline", () => {
    const later = { ...datum, claimDeadline: datum.claimDeadline + 10 };
    const parts = reclaimParts({
      allocations: [
        { utxo: fakeUtxo(0, datum), datum },
        { utxo: fakeUtxo(1, later), datum: later },
      ],
      script: vestingScript(),
    }).flat();
    const kinds = parts.map((p) => (p as { kind: string }).kind);
    expect(kinds).toEqual(["spend", "spend", "guard", "validity"]);
    expect(parts[3]).toMatchObject({ from: later.claimDeadline + 1 });
  });

  it("refuses allocations of different funders", () => {
    const other = { ...datum, funder: { kind: "key" as const, hash: "f1".repeat(28) } };
    expect(() =>
      reclaimParts({
        allocations: [
          { utxo: fakeUtxo(0, datum), datum },
          { utxo: fakeUtxo(1, other), datum: other },
        ],
        script: vestingScript(),
      }),
    ).toThrow(/one funder/);
  });
});

describe("vesting datum decoding", () => {
  it("decodes the shared stream vector", () => {
    expect(vestingDatumFromCbor(VECTOR_STREAM_CBOR)).toEqual(streamDatumFor(VECTOR, VECTOR_START));
  });
});

describe("vesting Claim continuation", () => {
  const datum = streamDatumFor({ ...VECTOR, reward: [token(1_000_000n)] }, 0);
  const halfway = (datum.startTime + datum.endTime) / 2;
  const address = vestingScriptAddress(0);

  it("needs more than the 1.5 ada claimParts defaults to for a token-only stream", () => {
    const min = continuationMinLovelace(address, datum, halfway);
    expect(min).toBeGreaterThan(1_500_000n);
    expect(min).toBe(
      minLovelaceFor(address, { [TOKEN_UNIT]: 500_000n }, vestingDatumToData(datum)),
    );
  });

  it("sizes a stream with ada by its remaining bundle", () => {
    const both = streamDatumFor({ ...VECTOR, reward: [ada(10_000_000n), token(1_000_000n)] }, 0);
    expect(continuationMinLovelace(address, both, halfway)).toBe(
      minLovelaceFor(
        address,
        { lovelace: 5_000_000n, [TOKEN_UNIT]: 500_000n },
        vestingDatumToData(both),
      ),
    );
  });
});

describe("chainNow (lower bounds follow the chain tip)", () => {
  const wall = 1_800_000_000_000;
  const tipAt = (ms: number) => ({ fetchLatestBlock: async () => ({ time: ms / 1000 }) });

  it("uses the latest block's time when the tip trails the wall clock", async () => {
    // Preview: the tip was 74 s behind the clock when a vest built at
    // `Date.now() - 2 s` was refused (OutsideValidityIntervalUTxO).
    expect(await chainNow(tipAt(wall - 74_000), wall)).toBe(wall - 74_000);
  });

  it("never goes past the wall clock", async () => {
    expect(await chainNow(tipAt(wall + 5_000), wall)).toBe(wall);
  });

  it("falls back to a lagged wall clock without fetchLatestBlock", async () => {
    expect(await chainNow({}, wall)).toBe(wall - 60_000);
    expect(await chainNow({}, wall, 10_000)).toBe(wall - 10_000);
  });

  it("refuses a block without a time", async () => {
    await expect(chainNow({ fetchLatestBlock: async () => ({}) }, wall)).rejects.toThrow(/no time/);
  });
});
