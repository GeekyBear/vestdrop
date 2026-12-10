import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, type NetworkInput, output, TxBuilder, type UTxO, YaciProvider } from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AllocationDatum,
  allocationDatumOf,
  claimAllocationParts,
  keyCredentialOf,
  RewardAllocationContract,
  streamDatumFor,
  vestingDatumOf,
} from "./allocation.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { resolveNetwork } from "./node.js";

// Devnet round-trip of spec/reward-allocation.md: Fund → Claim → vesting
// Claim → vesting Cancel, and Fund → Reclaim. Runs only when a devnet is up
// (INDEXER_URL, as `just test-integration` sets it) and a blueprint is
// bundled; skips otherwise so `just test` stays green without a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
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
    return { wallet, address, contract: new RewardAllocationContract({ provider, network, wallet }) };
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
    funder = await party();
    beneficiary = await party();
  }, 120_000);

  it("funds, claims into a stream, vests, and cancels the rest", async () => {
    const now = Date.now();
    const terms: AllocationDatum = {
      campaignId: "c0ffee",
      funder: keyCredentialOf(funder.address),
      beneficiary: keyCredentialOf(beneficiary.address),
      amount: 20n * ADA,
      vestingDuration: 20_000,
      recoveryGrace: 10_000,
      claimDeadline: now + 120_000,
    };

    // Fund.
    const fundHash = await submit(await funder.contract.fund([terms]));
    const [allocation] = await funder.contract.allocationsOf(fundHash);
    expect(allocation).toBeDefined();
    expect(allocationDatumOf(allocation!)).toEqual(terms);
    expect(lovelaceOf(allocation!)).toBe(terms.amount);

    // A backdated stream is rejected by the script itself: the builder
    // evaluates the real validator and refuses the transaction.
    const until = beneficiary.contract.slotStart(Date.now() + 15_000);
    const honest = claimAllocationParts({
      allocationUtxo: allocation!,
      datum: terms,
      script: beneficiary.contract.script,
      streamAddress: beneficiary.contract.streamAddress,
      until,
    });
    const backdated = honest.map((p, i) =>
      i === 1
        ? output({
            address: beneficiary.contract.streamAddress,
            value: { lovelace: terms.amount },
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
    expect(lovelaceOf(streamUtxo!)).toBe(terms.amount);

    // Vesting Claim halfway through: part is paid, the rest stays locked.
    await waitUntil(stream.startTime + terms.vestingDuration / 2 + 2_000);
    const vestHash = await submit(await beneficiary.contract.claimStream(streamUtxo!));
    const continuation = await beneficiary.contract.streamOf(vestHash);
    expect(continuation).toBeDefined();
    const left = lovelaceOf(continuation!);
    expect(left).toBeGreaterThan(0n);
    expect(left).toBeLessThan(terms.amount);
    expect(vestingDatumOf(continuation!)).toEqual(stream);

    // Vesting Cancel after recoveryTime: the funder takes what is left.
    await waitUntil(stream.recoveryTime + 3_000);
    const cancelHash = await submit(await funder.contract.cancelStream(continuation!));
    expect(await funder.contract.streamOf(cancelHash)).toBeUndefined();
  }, 240_000);

  it("lets the funder reclaim an expired allocation, and not before", async () => {
    const terms: AllocationDatum = {
      campaignId: "c0ffee",
      funder: keyCredentialOf(funder.address),
      beneficiary: keyCredentialOf(beneficiary.address),
      amount: 5n * ADA,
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
