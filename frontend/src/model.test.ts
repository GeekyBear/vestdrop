import { vestingDatumToData } from "@contracts-library/meshjs";
import { serializeData, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import {
  type AllocationDatum,
  allocationDatumToData,
  allocationValue,
  FEE_ADDRESS,
  FEE_BPS,
  feeOf,
  streamDatumFor,
} from "vestdrop-off-chain";

import {
  addValues,
  allocationPhase,
  decodeAllocations,
  decodeStreams,
  formatAda,
  formatReward,
  formatValue,
  fundSummary,
  hexToUtf8,
  isUnderfunded,
  parseAda,
  parseBeneficiaries,
  parseTokenQuantity,
  shortfall,
  streamProgress,
  tokensOf,
  utf8ToHex,
  valueFrom,
  walletView,
} from "./model";

const ME = { kind: "key", hash: "aa".repeat(28) } as const;
const OTHER = { kind: "key", hash: "bb".repeat(28) } as const;

const alloc = (over: Partial<AllocationDatum> = {}): AllocationDatum => ({
  campaignId: utf8ToHex("test"),
  funder: OTHER,
  beneficiary: ME,
  reward: [{ policyId: "", assetName: "", total: 10_000_000n }],
  vestingDuration: 1_000,
  recoveryGrace: 1_000,
  claimDeadline: 5_000,
  ...over,
});

const utxo = (i: number, lovelace: bigint, plutusData?: string): UTxO => ({
  input: { txHash: "cd".repeat(32), outputIndex: i },
  output: { address: "addr_test1", amount: [{ unit: "lovelace", quantity: lovelace.toString() }], plutusData },
});

const cbor = (d: Parameters<typeof serializeData>[0]) => serializeData(d) as string;

describe("decoding", () => {
  it("keeps allocations and skips junk at the address", () => {
    const utxos = [
      utxo(0, 10_000_000n, cbor(allocationDatumToData(alloc()))),
      utxo(1, 5_000_000n),
      utxo(2, 5_000_000n, cbor(vestingDatumToData(streamDatumFor(alloc(), 0)))),
    ];
    expect(decodeAllocations(utxos).map((a) => a.utxo.input.outputIndex)).toEqual([0]);
    expect(decodeStreams(utxos).map((s) => s.utxo.input.outputIndex)).toEqual([2]);
  });

  it("splits by role", () => {
    const a = decodeAllocations([
      utxo(0, 10_000_000n, cbor(allocationDatumToData(alloc()))),
      utxo(1, 10_000_000n, cbor(allocationDatumToData(alloc({ funder: ME, beneficiary: OTHER })))),
    ]);
    const s = decodeStreams([utxo(2, 10_000_000n, cbor(vestingDatumToData(streamDatumFor(alloc(), 0))))]);
    const v = walletView(a, s, ME);
    expect(v.toClaim.map((x) => x.utxo.input.outputIndex)).toEqual([0]);
    expect(v.funded.map((x) => x.utxo.input.outputIndex)).toEqual([1]);
    expect(v.receiving).toHaveLength(1);
    expect(v.locked).toHaveLength(0);
    expect(walletView(a, s, OTHER).locked).toHaveLength(1);
  });
});

describe("phases", () => {
  it("claims stop at the deadline", () => {
    expect(allocationPhase(alloc(), 4_999)).toBe("open");
    expect(allocationPhase(alloc(), 5_000)).toBe("expired");
  });

  it("stream progress", () => {
    const d = streamDatumFor(alloc(), 1_000); // vests 1000 → 2000, recoverable at 3000
    const [s] = decodeStreams([utxo(0, 10_000_000n, cbor(vestingDatumToData(d)))]);
    expect(streamProgress(s!, 500)).toMatchObject({ claimable: {}, withdrawn: {} });
    expect(streamProgress(s!, 500).assets[0]).toMatchObject({ vested: 0n, claimable: 0n });
    expect(streamProgress(s!, 1_500)).toMatchObject({ claimable: { lovelace: 5_000_000n }, fraction: 0.5 });
    expect(streamProgress(s!, 2_500)).toMatchObject({ claimable: { lovelace: 10_000_000n }, canCancel: false });
    expect(streamProgress(s!, 3_000).canCancel).toBe(true);
    // After a 4 ada withdrawal, 6 ada remain locked.
    const [t] = decodeStreams([utxo(0, 6_000_000n, cbor(vestingDatumToData(d)))]);
    expect(streamProgress(t!, 1_500)).toMatchObject({
      withdrawn: { lovelace: 4_000_000n },
      claimable: { lovelace: 1_000_000n },
      held: { lovelace: 6_000_000n },
    });
  });
});

describe("units", () => {
  it("parses and formats ada", () => {
    expect(parseAda("12.5")).toBe(12_500_000n);
    expect(parseAda("3")).toBe(3_000_000n);
    expect(() => parseAda("1.2345678")).toThrow();
    expect(() => parseAda("-1")).toThrow();
    expect(formatAda(12_500_000n)).toBe("12.5");
    expect(formatAda(1_234_000_000n)).toBe("1,234");
  });

  it("round-trips campaign names", () => {
    expect(hexToUtf8(utf8ToHex("Q4 ñandú"))).toBe("Q4 ñandú");
    expect(hexToUtf8("ff")).toBe("ff");
  });

  it("parses beneficiary lists", () => {
    expect(parseBeneficiaries("addr_test1a 5\n\n# note\naddr_test1b, 2.5")).toEqual([
      { address: "addr_test1a", amount: 5_000_000n },
      { address: "addr_test1b", amount: 2_500_000n },
    ]);
    expect(() => parseBeneficiaries("addr_test1a")).toThrow(/Line 1/);
    expect(parseBeneficiaries("addr_test1a 1000", parseTokenQuantity)).toEqual([
      { address: "addr_test1a", amount: 1_000n },
    ]);
    expect(() => parseBeneficiaries("addr_test1a 2.5", parseTokenQuantity)).toThrow(/Line 1.*whole/);
  });
});

describe("reward bundles", () => {
  const TOKEN = { policyId: "cc".repeat(28), assetName: utf8ToHex("REWARD"), total: 1_000n };
  const ADA_10 = { policyId: "", assetName: "", total: 10_000_000n };

  it("formats ada and named tokens", () => {
    expect(formatReward([ADA_10, TOKEN])).toBe(`${formatAda(10_000_000n)} ₳ + 1,000 REWARD`);
    expect(formatReward([{ ...TOKEN, assetName: "00ff" }])).toBe("1,000 cccccccc…00ff");
  });

  it("flags an allocation short of any reward asset", () => {
    const datum = alloc({ reward: [ADA_10, TOKEN] });
    const held = (tokens: bigint): UTxO => ({
      ...utxo(0, 12_000_000n),
      output: {
        address: "addr_test1",
        amount: [
          { unit: "lovelace", quantity: "12000000" },
          { unit: TOKEN.policyId + TOKEN.assetName, quantity: tokens.toString() },
        ],
      },
    });
    expect(isUnderfunded({ utxo: held(1_000n), datum })).toBe(false);
    expect(isUnderfunded({ utxo: held(999n), datum })).toBe(true);
  });

  it("tracks a token stream per asset", () => {
    const d = streamDatumFor(alloc({ reward: [TOKEN] }), 1_000); // vests 1000 → 2000
    const unit = TOKEN.policyId + TOKEN.assetName;
    const held = (tokens: bigint): UTxO => ({
      ...utxo(0, 0n),
      output: {
        address: "addr_test1",
        amount: [
          { unit: "lovelace", quantity: "1500000" },
          { unit, quantity: tokens.toString() },
        ],
        plutusData: cbor(vestingDatumToData(d)),
      },
    });
    const [s] = decodeStreams([held(1_000n)]);
    const p = streamProgress(s!, 1_500);
    // Only the bundle's assets are schedule-protected: the min-ada is not "claimable".
    expect(p.claimable).toEqual({ [unit]: 500n });
    expect(p.held).toEqual({ lovelace: 1_500_000n, [unit]: 1_000n });
    const [t] = decodeStreams([held(600n)]);
    expect(streamProgress(t!, 1_500)).toMatchObject({ withdrawn: { [unit]: 400n }, claimable: { [unit]: 100n } });
  });
});

describe("values", () => {
  const UNIT = "cc".repeat(28) + utf8ToHex("REWARD");
  const OTHER_UNIT = "dd".repeat(28) + "00ff";

  it("sums, compares and formats values", () => {
    const v = valueFrom(
      [{ unit: "lovelace", quantity: "2000000" }, { unit: UNIT, quantity: "5" }],
      [{ unit: "lovelace", quantity: "500000" }, { unit: OTHER_UNIT, quantity: "0" }],
    );
    expect(v).toEqual({ lovelace: 2_500_000n, [UNIT]: 5n });
    expect(addValues(v, { [UNIT]: -5n })).toEqual({ lovelace: 2_500_000n });
    expect(shortfall({ lovelace: 3_000_000n, [UNIT]: 5n }, v)).toEqual({ lovelace: 500_000n });
    expect(shortfall(v, v)).toEqual({});
    expect(formatValue({ [OTHER_UNIT]: 7n, [UNIT]: 1_000n, lovelace: 1_500_000n })).toBe(
      "1.5 ₳ + 1,000 REWARD + 7 dddddddd…00ff",
    );
    expect(formatValue({})).toBe("0 ₳");
  });

  it("lists the wallet's tokens", () => {
    expect(tokensOf({ lovelace: 1n, [OTHER_UNIT]: 7n, [UNIT]: 3n }).map((t) => t.assetName)).toEqual([
      "00ff", // "dddddddd…00ff" sorts before "REWARD"
      utf8ToHex("REWARD"),
    ]);
  });

  it("parses token quantities", () => {
    expect(parseTokenQuantity(" 42 ")).toBe(42n);
    expect(() => parseTokenQuantity("1.5")).toThrow();
    expect(() => parseTokenQuantity("-3")).toThrow();
  });
});

describe("fund summary", () => {
  const fee = { address: FEE_ADDRESS.preprod!, bps: FEE_BPS };
  const lock = (d: AllocationDatum) => allocationValue(d, fee, FEE_ADDRESS.preprod!);
  const token = { policyId: "cc".repeat(28), assetName: utf8ToHex("REWARD") };
  const unit = token.policyId + token.assetName;

  it("splits an ada Fund into reward, fee and deposit", () => {
    const allocations = [alloc(), alloc({ beneficiary: OTHER })];
    const s = fundSummary(allocations, (t) => feeOf(t, FEE_BPS), lock);
    expect(s.reward).toEqual({ lovelace: 20_000_000n });
    expect(s.fee).toEqual({ lovelace: 50_000n }); // 0.25 % of 10 ada, twice
    expect(s.deposit).toBeGreaterThan(0n);
    expect(s.total).toEqual(addValues(lock(allocations[0]!), lock(allocations[1]!)));
    expect(s.total.lovelace).toBe(20_050_000n + s.deposit);
  });

  it("charges the token fee in the token, the deposit in ada", () => {
    const s = fundSummary([alloc({ reward: [{ ...token, total: 1_000n }] })], (t) => feeOf(t, FEE_BPS), lock);
    expect(s.reward).toEqual({ [unit]: 1_000n });
    expect(s.fee).toEqual({ [unit]: 2n }); // floor(1000 * 25 / 10000)
    expect(s.total[unit]).toBe(1_002n);
    expect(s.total.lovelace).toBe(s.deposit);
  });

  it("drops a fee that rounds to zero", () => {
    const s = fundSummary([alloc({ reward: [{ ...token, total: 300n }] })], (t) => feeOf(t, FEE_BPS), lock);
    expect(s.fee).toEqual({});
    expect(s.total[unit]).toBe(300n);
  });
});
