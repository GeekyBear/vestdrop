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
  allocationDatumToData,
  allocationScript,
  assertValidAllocation,
  blueprintVestingHash,
  chainNow,
  claimAllocationParts,
  fundParts,
  reclaimParts,
  scriptAuthorizersOf,
  streamDatumFor,
  unregisteredScriptAuthorizers,
  VESTING_SCRIPT_HASH,
  vestingDatumFromCbor,
} from "./allocation.js";
import { bundledBlueprint, hasBundledBlueprint } from "./blueprint.js";

// Offline tests: encoding, validation and the parts each builder emits. The
// devnet round-trip is in allocation.integration.test.ts.

/**
 * Shared vector. The same datum and stream, and the same CBOR, are asserted in
 * on-chain/validators/reward_allocation.test.ak
 * (`vector_allocation_datum_cbor`, `vector_stream_datum_cbor`): if either side
 * changes its encoding, both tests break.
 */
const VECTOR: AllocationDatum = {
  campaignId: stringToHex("campaign-1"),
  funder: { kind: "key", hash: "f0".repeat(28) },
  beneficiary: { kind: "script", hash: "d0".repeat(28) },
  amount: 10_000_000n,
  vestingDuration: 100_000,
  recoveryGrace: 50_000,
  claimDeadline: 1_000_000,
};
const VECTOR_START = 900_000;
const VECTOR_ALLOCATION_CBOR =
  "d8799f4a63616d706169676e2d31d8799f581cf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0ffd87a9f581cd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0ff1a009896801a000186a019c3501a000f4240ff";
const VECTOR_STREAM_CBOR =
  "d8799fd87a9f581cd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0ffd8799f581cf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0ff9fd8799f40401a00989680ffff1a000dbba01a000f42401a00100590ff";

const NOW = 500_000;

function fakeUtxo(index: number, datum: AllocationDatum): UTxO {
  return {
    input: { txHash: "11".repeat(32), outputIndex: index },
    output: {
      address: vestingScriptAddress(0), // any valid script address
      amount: [{ unit: "lovelace", quantity: datum.amount.toString() }],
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
      vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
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

  it.runIf(hasBundledBlueprint())("applies the vesting hash to reward_allocation", () => {
    const script = allocationScript(bundledBlueprint!);
    expect(resolveScriptHash(script.code, "V3")).toMatch(/^[0-9a-f]{56}$/);
  });

  it.runIf(hasBundledBlueprint())("refuses a mismatched vesting hash", () => {
    expect(() => allocationScript(bundledBlueprint!, "00".repeat(28))).toThrow(/differs/);
  });
});

describe("Fund", () => {
  const ok: AllocationDatum = { ...VECTOR, claimDeadline: NOW + 1 };
  const bad = (patch: Partial<AllocationDatum>) => () =>
    assertValidAllocation({ ...ok, ...patch }, NOW);

  it("accepts a valid allocation", () => {
    expect(() => assertValidAllocation(ok, NOW)).not.toThrow();
  });
  it("rejects amount <= 0", () => expect(bad({ amount: 0n })).toThrow(/amount/));
  it("rejects amount below min-ada", () =>
    expect(bad({ amount: ADA })).toThrow(/below/));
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

  it("locks exactly amount with an inline datum, one output each", () => {
    const parts = fundParts({
      allocations: [ok, { ...ok, amount: 3n * ADA }],
      allocationAddress: vestingScriptAddress(0),
      now: NOW,
    });
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatchObject({
      kind: "output",
      output: {
        address: vestingScriptAddress(0),
        amount: { coin: "3000000" },
        plutus_data: {
          type: "DATA",
          value: { type: "CBOR", hex: serializeData(allocationDatumToData({ ...ok, amount: 3n * ADA })) },
        },
      },
    });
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
    streamAddress: vestingScriptAddress(0),
    until: VECTOR_START,
  };

  it("spends the allocation, creates the stream at `until`, signs, bounds", () => {
    const parts = claimAllocationParts(base).flat();
    const kinds = parts.map((p) => (p as { kind: string }).kind);
    expect(kinds).toEqual(["spend", "output", "guard", "validity"]);
    expect(parts[1]).toMatchObject({
      kind: "output",
      output: {
        address: vestingScriptAddress(0),
        amount: { coin: datum.amount.toString() },
        plutus_data: {
          value: { hex: serializeData(vestingDatumToData(streamDatumFor(datum, VECTOR_START))) },
        },
      },
    });
    expect(parts[3]).toMatchObject({ kind: "validity", until: VECTOR_START });
  });

  it("refuses an upper bound after the deadline", () => {
    expect(() => claimAllocationParts({ ...base, until: datum.claimDeadline + 1 })).toThrow(
      /claimDeadline/,
    );
  });

  it("refuses an allocation that fails A4", () => {
    const zero = { ...datum, recoveryGrace: 0 };
    expect(() => claimAllocationParts({ ...base, datum: zero })).toThrow(/A4/);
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
