import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  guard,
  MeshWallet,
  mint,
  type NativeScript,
  type NetworkInput,
  output,
  resolveNativeScriptHash,
  serializeData,
  stringToHex,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { vestingDatumToData, type VestedAsset } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AllocationDatum,
  allocationDatumOf,
  claimAllocationParts,
  type FeeConfig,
  keyCredentialOf,
  RewardAllocationContract,
  streamDatumFor,
  vestingDatumOf,
} from "./allocation.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { resolveNetwork } from "./node.js";
import { FEE_BPS, feesOf, outputReferenceToData } from "./protocol.js";

// Devnet round-trip of spec/reward-allocation.md: Fund → Claim → vesting
// Claim → vesting Cancel, a token campaign, and Fund → Reclaim. Every Claim
// is checked for its fee output (A6). Runs only when a devnet is up
// (INDEXER_URL, as `just test-integration` sets it) and a blueprint is
// bundled; skips otherwise so `just test` stays green without a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
const MAX_BATCH = 100;
const MAX_TOKEN_BATCH = 60;
const ada = (total: bigint): VestedAsset => ({ policyId: "", assetName: "", total });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (time: number) => {
  while (Date.now() < time) await wait(Math.min(1000, time - Date.now()));
};

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  for (let i = 0; i < tries; i++) {
    try {
      const v = await fn();
      if (ok(v)) return v;
    } catch {
      // not indexed yet
    }
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

const confirmed = (provider: YaciProvider, txHash: string) =>
  poll(() => provider.fetchUTxOs(txHash), (u) => u.length > 0);

type Party = { wallet: MeshWallet; address: string; contract: RewardAllocationContract };

(canRun ? describe : describe.skip)("reward allocation on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  let network: NetworkInput;
  let funder: Party;
  let beneficiary: Party;
  /** Fees go to a fresh wallet's address, so its UTxOs are the fee outputs. */
  let fee: FeeConfig;

  /**
   * Faucet top-up, retried: the faucet spends one UTxO per top-up, so two
   * concurrent ones (another test file running in parallel) can collide.
   * Waits until the address holds `expected` UTxOs.
   */
  async function topup(address: string, ada: string, expected: number) {
    for (let attempt = 0; ; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= expected, 30);
        return;
      } catch (err) {
        if (attempt >= 5) throw err;
        await wait(2000 + 1000 * attempt);
      }
    }
  }

  async function party(): Promise<Party> {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    // Wallets and contracts share one provider: a submit clears its UTxO cache.
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    await topup(address, "10", 1); // collateral (ADA, not lovelace)
    await topup(address, "10000", 2);
    return { wallet, address, contract: new RewardAllocationContract({ provider, network, wallet, fee }) };
  }

  async function brewAddress(): Promise<string> {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    await wallet.init();
    return wallet.getChangeAddress();
  }

  const quantityOf = (u: UTxO, a: VestedAsset) =>
    BigInt(
      u.output.amount.find((x) => x.unit === (a.policyId === "" ? "lovelace" : a.policyId + a.assetName))
        ?.quantity ?? "0",
    );

  /** A6 on the chain: the claim paid each fee to the fee address, tagged with the allocation's ref. */
  async function expectFeePaid(claimHash: string, allocation: UTxO, reward: VestedAsset[]) {
    const outputs = await provider.fetchUTxOs(claimHash);
    const feeOutputs = outputs.filter((u) => u.output.address === fee.address);
    expect(feeOutputs).toHaveLength(1);
    expect(feeOutputs[0]!.output.plutusData).toBe(serializeData(outputReferenceToData(allocation.input)));
    for (const f of feesOf(reward, fee.bps)) expect(quantityOf(feeOutputs[0]!, f)).toBeGreaterThanOrEqual(f.total);
  }

  /** Mint `quantity` of a token under a policy of `party`'s key, to `party`. */
  async function mintToken(party: Party, name: string, quantity: bigint): Promise<VestedAsset> {
    const keyHash = keyCredentialOf(party.address).hash;
    const policy: NativeScript = { type: "sig", keyHash };
    const assetName = stringToHex(name);
    await submit(
      await new TxBuilder({ network, provider }).build(
        [mint.native({ script: policy, assets: { [assetName]: quantity } }), guard.pubKey({ keyHash })],
        { payer: party.wallet },
      ),
    );
    return { policyId: resolveNativeScriptHash(policy), assetName, total: quantity };
  }

  async function submit(built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) {
    await built.sign();
    await built.submit();
    await confirmed(provider, built.txHash);
    return built.txHash;
  }

  const lovelaceOf = (u: UTxO) =>
    BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

  beforeAll(async () => {
    network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    fee = { address: await brewAddress(), bps: FEE_BPS };
    funder = await party();
    beneficiary = await party();
  }, 120_000);

  it("funds, claims into a stream, vests, and cancels the rest", async () => {
    const now = Date.now();
    const terms: AllocationDatum = {
      campaignId: "c0ffee",
      funder: keyCredentialOf(funder.address),
      beneficiary: keyCredentialOf(beneficiary.address),
      reward: [ada(20n * ADA)],
      vestingDuration: 20_000,
      recoveryGrace: 10_000,
      claimDeadline: now + 120_000,
    };

    // Fund.
    const fundHash = await submit(await funder.contract.fund([terms]));
    const [allocation] = await funder.contract.allocationsOf(fundHash);
    expect(allocation).toBeDefined();
    expect(allocationDatumOf(allocation!)).toEqual(terms);
    expect(lovelaceOf(allocation!)).toBe(funder.contract.allocationValue(terms).lovelace);

    // A backdated stream is rejected by the script itself: the builder
    // evaluates the real validator and refuses the transaction.
    const until = beneficiary.contract.slotStart(Date.now() + 15_000);
    const honest = claimAllocationParts({
      allocationUtxo: allocation!,
      datum: terms,
      script: beneficiary.contract.script,
      fee,
      streamAddress: beneficiary.contract.streamAddress,
      until,
    });
    const backdated = honest.map((p, i) =>
      i === 1
        ? output({
            address: beneficiary.contract.streamAddress,
            value: { lovelace: 20n * ADA },
            datum: { type: "inline", data: vestingDatumToData(streamDatumFor(terms, until - 1000)) },
          })
        : p,
    );
    const rejection = await new TxBuilder({ network, provider })
      .build(backdated, { payer: beneficiary.wallet })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(rejection, "a backdated stream must not build").toBeDefined();
    // The failure must come from evaluating the validator, not from anything else.
    expect(String((rejection as Error)?.message ?? rejection)).toMatch(/script|evaluat|redeemer|validator/i);

    // Claim: the stream starts at the transaction's upper bound.
    const { tx: claimTx, stream } = await beneficiary.contract.claim(allocation!, { ttlMs: 15_000 });
    const claimHash = await submit(claimTx);
    const streamUtxo = await beneficiary.contract.streamOf(claimHash);
    expect(streamUtxo).toBeDefined();
    expect(vestingDatumOf(streamUtxo!)).toEqual(stream);
    expect(stream.startTime).toBeLessThanOrEqual(terms.claimDeadline);
    expect(lovelaceOf(streamUtxo!)).toBe(20n * ADA);
    await expectFeePaid(claimHash, allocation!, terms.reward);

    // Vesting Claim halfway through: part is paid, the rest stays locked.
    await waitUntil(stream.startTime + terms.vestingDuration / 2 + 2_000);
    const vestHash = await submit(await beneficiary.contract.claimStream(streamUtxo!));
    const continuation = await beneficiary.contract.streamOf(vestHash);
    expect(continuation).toBeDefined();
    const left = lovelaceOf(continuation!);
    expect(left).toBeGreaterThan(0n);
    expect(left).toBeLessThan(20n * ADA);
    expect(vestingDatumOf(continuation!)).toEqual(stream);

    // Vesting Cancel after recoveryTime: the funder takes what is left.
    await waitUntil(stream.recoveryTime + 3_000);
    const cancelHash = await submit(await funder.contract.cancelStream(continuation!));
    expect(await funder.contract.streamOf(cancelHash)).toBeUndefined();
  }, 240_000);

  it("runs a three-beneficiary campaign: one claims and vests in steps, the rest is reclaimed", async () => {
    const others = [await party(), await party()];
    const beneficiaries = [beneficiary, ...others];
    const vestingDuration = 30_000;
    const allTerms: AllocationDatum[] = beneficiaries.map((b, i) => ({
      campaignId: "ca3a",
      funder: keyCredentialOf(funder.address),
      beneficiary: keyCredentialOf(b.address),
      reward: [ada(BigInt(10 + i) * ADA)],
      vestingDuration,
      recoveryGrace: 10_000,
      claimDeadline: Date.now() + 60_000,
    }));

    // Fund: one transaction, one allocation output per beneficiary.
    const fundHash = await submit(await funder.contract.fund(allTerms));
    const allocations = await funder.contract.allocationsOf(fundHash);
    expect(allocations.map(allocationDatumOf)).toEqual(allTerms);
    expect(allocations.map(lovelaceOf)).toEqual(
      allTerms.map((t) => funder.contract.allocationValue(t).lovelace),
    );

    // Only its own beneficiary can claim an allocation (A1): the second
    // beneficiary cannot take the first one's. The transaction builds (the
    // datum's beneficiary is a required signer, and script evaluation does
    // not check signatures), but its key cannot sign it: refused at the
    // latest when the node misses that witness.
    const stolen = async () => {
      const { tx } = await others[0]!.contract.claim(allocations[0]!, { ttlMs: 15_000 });
      await tx.sign();
      await tx.submit();
    };
    await expect(stolen()).rejects.toThrow();
    expect(await funder.contract.allocationsOf(fundHash)).toHaveLength(3);

    // The first beneficiary claims.
    const { tx: claimTx, stream } = await beneficiary.contract.claim(allocations[0]!, { ttlMs: 15_000 });
    const claimHash = await submit(claimTx);
    let streamUtxo = await beneficiary.contract.streamOf(claimHash);
    expect(streamUtxo).toBeDefined();
    expect(lovelaceOf(streamUtxo!)).toBe(10n * ADA);
    await expectFeePaid(claimHash, allocations[0]!, allTerms[0]!.reward);

    // Vesting pays progressively: what is left shrinks at each withdrawal,
    // and the last one, after end_time, empties the stream.
    const remaining: bigint[] = [];
    for (const at of [vestingDuration / 3, (2 * vestingDuration) / 3]) {
      await waitUntil(stream.startTime + at + 2_000);
      const hash = await submit(await beneficiary.contract.claimStream(streamUtxo!));
      streamUtxo = await beneficiary.contract.streamOf(hash);
      expect(streamUtxo).toBeDefined();
      expect(vestingDatumOf(streamUtxo!)).toEqual(stream);
      remaining.push(lovelaceOf(streamUtxo!));
    }
    expect(remaining[0]).toBeLessThan(10n * ADA);
    expect(remaining[1]).toBeLessThan(remaining[0]!);
    expect(remaining[1]).toBeGreaterThan(0n);
    await waitUntil(stream.endTime + 2_000);
    const lastHash = await submit(await beneficiary.contract.claimStream(streamUtxo!));
    expect(await beneficiary.contract.streamOf(lastHash)).toBeUndefined();

    // The other two never claim: after the deadline the funder takes both
    // back in one transaction.
    await waitUntil(allTerms[0]!.claimDeadline + 3_000);
    const unclaimed = allocations.slice(1);
    const reclaimHash = await submit(await funder.contract.reclaim(unclaimed));
    expect(await funder.contract.allocationsOf(fundHash)).toHaveLength(0);
    expect(await funder.contract.allocationsOf(reclaimHash)).toHaveLength(0);
  }, 300_000);

  it("runs a token campaign: ada + token rewards, fee in both, vesting and reclaim", async () => {
    const reward = await mintToken(funder, "VESTDROP", 1_000_000_000n);
    const others = [await party(), await party()];
    const beneficiaries = [beneficiary, ...others];
    const vestingDuration = 20_000;
    const allTerms: AllocationDatum[] = beneficiaries.map((b, i) => ({
      campaignId: "70ce",
      funder: keyCredentialOf(funder.address),
      beneficiary: keyCredentialOf(b.address),
      // Ada sorts first: ("", "") is the smallest key.
      reward: [ada(5n * ADA), { ...reward, total: BigInt(i + 1) * 1_000_000n }],
      vestingDuration,
      recoveryGrace: 10_000,
      claimDeadline: Date.now() + 60_000,
    }));

    const fundHash = await submit(await funder.contract.fund(allTerms));
    const allocations = await funder.contract.allocationsOf(fundHash);
    expect(allocations.map(allocationDatumOf)).toEqual(allTerms);
    allocations.forEach((u, i) => {
      // The reward and its fee, per asset; the deposit in lovelace.
      expect(quantityOf(u, reward)).toBe(allTerms[i]!.reward[1]!.total + feesOf(allTerms[i]!.reward, fee.bps)[1]!.total);
      expect(lovelaceOf(u)).toBe(funder.contract.allocationValue(allTerms[i]!).lovelace);
    });

    // A claim without the fee output is refused by the script (A6).
    const until = others[0]!.contract.slotStart(Date.now() + 15_000);
    const withoutFee = claimAllocationParts({
      allocationUtxo: allocations[1]!,
      datum: allTerms[1]!,
      script: others[0]!.contract.script,
      fee,
      streamAddress: others[0]!.contract.streamAddress,
      until,
    }).filter((p) => (p as { label?: string }).label !== "fee");
    const refused = await new TxBuilder({ network, provider })
      .build(withoutFee, { payer: others[0]!.wallet })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    expect(refused, "a claim without the fee must not build").toBeDefined();
    expect(String((refused as Error)?.message ?? refused)).toMatch(/script|evaluat|redeemer|validator/i);

    // The first beneficiary claims: stream of both assets, fee of both assets.
    const { tx: claimTx, stream } = await beneficiary.contract.claim(allocations[0]!, { ttlMs: 15_000 });
    const claimHash = await submit(claimTx);
    let streamUtxo = await beneficiary.contract.streamOf(claimHash);
    expect(streamUtxo).toBeDefined();
    expect(vestingDatumOf(streamUtxo!).vesting).toEqual(allTerms[0]!.reward);
    for (const a of allTerms[0]!.reward) expect(quantityOf(streamUtxo!, a)).toBe(a.total);
    await expectFeePaid(claimHash, allocations[0]!, allTerms[0]!.reward);

    // Halfway: part of each asset is paid, the rest stays locked.
    await waitUntil(stream.startTime + vestingDuration / 2 + 2_000);
    streamUtxo = await beneficiary.contract.streamOf(
      await submit(await beneficiary.contract.claimStream(streamUtxo!)),
    );
    expect(streamUtxo).toBeDefined();
    const tokenLeft = quantityOf(streamUtxo!, reward);
    expect(tokenLeft).toBeGreaterThan(0n);
    expect(tokenLeft).toBeLessThan(1_000_000n);
    const before = (await provider.fetchAddressUTxOs(beneficiary.address)).reduce((s, u) => s + quantityOf(u, reward), 0n);
    expect(before).toBe(1_000_000n - tokenLeft);

    // After end_time the stream empties; the beneficiary holds the whole token reward.
    await waitUntil(stream.endTime + 2_000);
    const lastHash = await submit(await beneficiary.contract.claimStream(streamUtxo!));
    expect(await beneficiary.contract.streamOf(lastHash)).toBeUndefined();
    const held = await poll(
      () => provider.fetchAddressUTxOs(beneficiary.address),
      (us) => us.reduce((s, u) => s + quantityOf(u, reward), 0n) === 1_000_000n,
    );
    expect(held.length).toBeGreaterThan(0);

    // The other two are reclaimed together, tokens included, without a fee.
    await waitUntil(allTerms[0]!.claimDeadline + 3_000);
    const funderTokensBefore = (await provider.fetchAddressUTxOs(funder.address)).reduce(
      (s, u) => s + quantityOf(u, reward),
      0n,
    );
    await submit(await funder.contract.reclaim(allocations.slice(1)));
    const funderTokens = await poll(
      () => provider.fetchAddressUTxOs(funder.address),
      (us) => us.reduce((s, u) => s + quantityOf(u, reward), 0n) > funderTokensBefore,
    );
    expect(funderTokens.reduce((s, u) => s + quantityOf(u, reward), 0n) - funderTokensBefore).toBe(
      allocations.slice(1).reduce((s, u) => s + quantityOf(u, reward), 0n),
    );
    expect(await funder.contract.allocationsOf(fundHash)).toHaveLength(0);
  }, 300_000);

  it(`funds and reclaims a batch of ${MAX_TOKEN_BATCH} ada + token allocations, one transaction each`, async () => {
    // The documented batch size for token rewards (spec: Batch size). An
    // allocation with a token costs ~238 bytes (datum and value grow), so
    // about 66 fit in 16 384; 60 leaves room for the funder's inputs.
    const reward = await mintToken(funder, "BATCH", 1_000_000_000n);
    const claimDeadline = Date.now() + 25_000;
    const batch: AllocationDatum[] = Array.from({ length: MAX_TOKEN_BATCH }, (_, i) => ({
      campaignId: "ba7d",
      funder: keyCredentialOf(funder.address),
      beneficiary: { kind: "key", hash: i.toString(16).padStart(56, "0") },
      reward: [ada(2n * ADA), { ...reward, total: 1_000_000n }],
      vestingDuration: 60_000,
      recoveryGrace: 60_000,
      claimDeadline,
    }));
    const fundHash = await submit(await funder.contract.fund(batch));
    const allocations = await funder.contract.allocationsOf(fundHash);
    expect(allocations).toHaveLength(MAX_TOKEN_BATCH);

    await waitUntil(claimDeadline + 3_000);
    await submit(await funder.contract.reclaim(allocations));
    expect(await funder.contract.allocationsOf(fundHash)).toHaveLength(0);
  }, 180_000);

  it(`funds and reclaims a batch of ${MAX_BATCH} allocations, one transaction each`, async () => {
    // The documented batch size for ada rewards (spec: Batch size). Reclaim
    // is cheaper per allocation than Fund (~54 bytes, ~45k memory).
    const claimDeadline = Date.now() + 20_000;
    const batch: AllocationDatum[] = Array.from({ length: MAX_BATCH }, (_, i) => ({
      campaignId: "ba7c",
      funder: keyCredentialOf(funder.address),
      beneficiary: { kind: "key", hash: i.toString(16).padStart(56, "0") },
      reward: [ada(2n * ADA)],
      vestingDuration: 60_000,
      recoveryGrace: 60_000,
      claimDeadline,
    }));
    const fundHash = await submit(await funder.contract.fund(batch));
    const allocations = await funder.contract.allocationsOf(fundHash);
    expect(allocations).toHaveLength(MAX_BATCH);

    await waitUntil(claimDeadline + 3_000);
    await submit(await funder.contract.reclaim(allocations));
    expect(await funder.contract.allocationsOf(fundHash)).toHaveLength(0);
  }, 180_000);

  it("lets the funder reclaim an expired allocation, and not before", async () => {
    const terms: AllocationDatum = {
      campaignId: "c0ffee",
      funder: keyCredentialOf(funder.address),
      beneficiary: keyCredentialOf(beneficiary.address),
      reward: [ada(5n * ADA)],
      vestingDuration: 20_000,
      recoveryGrace: 10_000,
      claimDeadline: Date.now() + 15_000,
    };
    const fundHash = await submit(await funder.contract.fund([terms, terms]));
    const allocations = await funder.contract.allocationsOf(fundHash);
    expect(allocations).toHaveLength(2);

    await expect(funder.contract.reclaim(allocations)).rejects.toThrow(/still claimable/);

    await waitUntil(terms.claimDeadline + 3_000);
    await expect(beneficiary.contract.claim(allocations[0]!)).rejects.toThrow(/claim window/);

    const reclaimHash = await submit(await funder.contract.reclaim(allocations));
    expect(await funder.contract.allocationsOf(reclaimHash)).toHaveLength(0);
  }, 180_000);
});
