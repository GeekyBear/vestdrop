import { ADA } from "@contracts-library/meshjs";

import { keyCredentialOf, PUBLIC_NETWORK_LAG_MS, vestingDatumOf } from "./allocation.js";
import { bundledBlueprint, findValidator, hasBundledBlueprint } from "./blueprint.js";
import { createRewardAllocationFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the transaction
// commands. Submits to the local devnet when INDEXER_URL is set in ../.env,
// else to Demeter. The acting wallet is MNEMONIC (off-chain/.env.local or the
// environment): run `fund`/`cancel`/`reclaim` as the funder and
// `claim`/`vest` as the beneficiary, e.g. `MNEMONIC="..." just claim <tx>`.
//
//   npx tsx src/cli.ts                         # status + this wallet's address
//   npx tsx src/cli.ts fund <beneficiary-addr> <lovelace> <deadline-min> [vesting-min] [grace-min]
//   npx tsx src/cli.ts claim <fund-tx> [output-index]
//   npx tsx src/cli.ts vest <stream-tx>        # vesting Claim (beneficiary)
//   npx tsx src/cli.ts cancel <stream-tx>      # vesting Cancel (funder)
//   npx tsx src/cli.ts reclaim <fund-tx>       # expired allocations (funder)

const MINUTE = 60_000;

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

/** Contract + wallet for MNEMONIC; on a devnet, an empty wallet is funded. */
async function connect() {
  const env = requireEnv();
  const ctx = await createRewardAllocationFromEnv({ env });
  const address = await ctx.wallet.getChangeAddress();
  if ((await ctx.wallet.getUtxos()).length === 0) {
    if (await topupOnDevnet(ctx.provider, address, "10000")) {
      console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet; wait a few seconds.`);
    }
  }
  // Lower bounds trail the tip on a public network (see PUBLIC_NETWORK_LAG_MS).
  const lagMs = env.provider.kind === "yaci" ? 0 : PUBLIC_NETWORK_LAG_MS;
  return { ...ctx, address, lagMs };
}

async function submit(built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) {
  await built.sign();
  await built.submit();
  return built.txHash;
}

const int = (value: string | undefined, name: string, fallback?: number): number => {
  if (value === undefined && fallback !== undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
};

async function status(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build the on-chain component first:");
    console.log("  just -f ../on-chain/Justfile build");
    return;
  }
  const code = findValidator(bundledBlueprint!, "reward_allocation.spend");
  console.log(`Bundled reward_allocation: ${code.length} hex chars`);
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  const { contract, wallet } = await createRewardAllocationFromEnv({ env: env.env });
  console.log(`Wallet:             ${await wallet.getChangeAddress()}`);
  console.log(`Allocation address: ${contract.allocationAddress}`);
  console.log(`Stream address:     ${contract.streamAddress}`);
}

async function fund(args: string[]): Promise<void> {
  const [beneficiaryAddress, lovelace, deadlineMin, vestingMin, graceMin] = args;
  if (!beneficiaryAddress || !lovelace || !deadlineMin) {
    throw new Error("usage: fund <beneficiary-addr> <lovelace> <deadline-min> [vesting-min] [grace-min]");
  }
  const { contract, address } = await connect();
  const now = Date.now();
  const built = await contract.fund([
    {
      campaignId: Buffer.from("vestdrop-cli").toString("hex"),
      funder: keyCredentialOf(address),
      beneficiary: keyCredentialOf(beneficiaryAddress),
      amount: BigInt(lovelace),
      vestingDuration: int(vestingMin, "vesting-min", 60) * MINUTE,
      recoveryGrace: int(graceMin, "grace-min", 24 * 60) * MINUTE,
      claimDeadline: now + int(deadlineMin, "deadline-min") * MINUTE,
    },
  ]);
  const txHash = await submit(built);
  console.log(`Allocation of ${Number(BigInt(lovelace)) / Number(ADA)} ADA funded.`);
  console.log(`  tx: ${txHash}`);
  console.log(`The beneficiary claims it with: claim ${txHash}`);
}

async function claim(args: string[]): Promise<void> {
  const [fundTx, index] = args;
  if (!fundTx) throw new Error("usage: claim <fund-tx> [output-index]");
  const { contract } = await connect();
  const allocations = await contract.allocationsOf(fundTx);
  const allocation =
    index === undefined
      ? allocations[0]
      : allocations.find((u) => u.input.outputIndex === Number(index));
  if (!allocation) throw new Error(`No unspent allocation from tx ${fundTx}`);
  const { tx, stream } = await contract.claim(allocation);
  const txHash = await submit(tx);
  console.log("Allocation claimed into a vesting stream.");
  console.log(`  tx:     ${txHash}`);
  console.log(`  vests:  ${new Date(stream.startTime).toISOString()} → ${new Date(stream.endTime).toISOString()}`);
  console.log(`  funder may cancel after ${new Date(stream.recoveryTime).toISOString()}`);
  console.log(`Withdraw what has vested with: vest ${txHash}`);
}

async function vest(args: string[]): Promise<void> {
  const [streamTx] = args;
  if (!streamTx) throw new Error("usage: vest <stream-tx>");
  const { contract, lagMs } = await connect();
  const stream = await contract.streamOf(streamTx);
  if (!stream) throw new Error(`No stream output in tx ${streamTx}`);
  const txHash = await submit(await contract.claimStream(stream, { lagMs }));
  console.log(`Vested funds withdrawn. tx: ${txHash}`);
  // What is left is locked again in this transaction's output, unless the
  // stream is fully vested. Computed from the datum: on a public network the
  // indexer does not know a just-submitted transaction yet (404).
  const datum = vestingDatumOf(stream);
  if (Date.now() < datum.endTime) {
    console.log(`Vesting ends ${new Date(datum.endTime).toISOString()}. Next time (once confirmed): vest ${txHash}`);
  }
}

async function cancel(args: string[]): Promise<void> {
  const [streamTx] = args;
  if (!streamTx) throw new Error("usage: cancel <stream-tx>");
  const { contract, lagMs } = await connect();
  const stream = await contract.streamOf(streamTx);
  if (!stream) throw new Error(`No stream output in tx ${streamTx}`);
  const datum = vestingDatumOf(stream);
  console.log(`Recovering stream (recovery time ${new Date(datum.recoveryTime).toISOString()}) ...`);
  console.log(`Stream cancelled. tx: ${await submit(await contract.cancelStream(stream, { lagMs }))}`);
}

async function reclaim(args: string[]): Promise<void> {
  const [fundTx] = args;
  if (!fundTx) throw new Error("usage: reclaim <fund-tx>");
  const { contract, lagMs } = await connect();
  const allocations = await contract.allocationsOf(fundTx);
  if (allocations.length === 0) throw new Error(`No unspent allocation from tx ${fundTx}`);
  const txHash = await submit(await contract.reclaim(allocations, { lagMs }));
  console.log(`${allocations.length} allocation(s) reclaimed. tx: ${txHash}`);
}

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  status: () => status(),
  fund,
  claim,
  vest,
  cancel,
  reclaim,
};

async function main(): Promise<void> {
  const [command = "status", ...args] = process.argv.slice(2);
  const run = COMMANDS[command];
  if (!run) throw new Error(`Unknown command "${command}". Use: ${Object.keys(COMMANDS).join(" | ")}`);
  await run(args);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
