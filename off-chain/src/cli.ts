import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { ADA, type VestedAsset } from "@contracts-library/meshjs";
import {
  guard,
  mint,
  type NativeScript,
  resolveNativeScriptHash,
  stringToHex,
  TxBuilder,
} from "@meshsdk/core";

import {
  keyCredentialOf,
  PUBLIC_NETWORK_LAG_MS,
  VESTING_SCRIPT_HASH,
  vestingDatumOf,
} from "./allocation.js";
import { bundledBlueprint, findValidator, hasBundledBlueprint } from "./blueprint.js";
import { feesOf } from "./protocol.js";
import { type Deployment, REFERENCE_LOCK, referenceScriptParts, scriptHash } from "./deploy.js";
import { createRewardAllocationFromEnv, loadEnv, resolveNetwork, topupOnDevnet } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the transaction
// commands. Submits to the local devnet when INDEXER_URL is set in ../.env,
// else to blockfrost.io or Demeter. The acting wallet is MNEMONIC (off-chain/.env.local or the
// environment): run `fund`/`cancel`/`reclaim` as the funder and
// `claim`/`vest` as the beneficiary, e.g. `MNEMONIC="..." just claim <tx>`.
//
//   npx tsx src/cli.ts                         # status + this wallet's address
//   npx tsx src/cli.ts fund <beneficiary-addr> <quantity> <deadline-min> [vesting-min] [grace-min] [--asset <policyId.assetNameHex>]
//                                              # reward in lovelace, or in the token given by --asset
//   npx tsx src/cli.ts claim <fund-tx> [output-index]
//   npx tsx src/cli.ts vest <stream-tx>        # vesting Claim (beneficiary)
//   npx tsx src/cli.ts cancel <stream-tx>      # vesting Cancel (funder)
//   npx tsx src/cli.ts reclaim <fund-tx>       # expired allocations (funder)
//   npx tsx src/cli.ts deploy [--force]        # reference scripts → ../deployed.json
//   npx tsx src/cli.ts mint-test-token <name> <quantity>  # a test token under this wallet's key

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
  return { ...ctx, env, address, lagMs };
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
  console.log(`Protocol fee:       ${contract.fee.bps} bps of each reward asset on Claim → ${contract.fee.address}`);
}

/** `args` without `--name value`, and that value (undefined when absent). */
function takeFlag(args: string[], name: string): [string[], string | undefined] {
  const i = args.indexOf(name);
  if (i < 0) return [args, undefined];
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return [[...args.slice(0, i), ...args.slice(i + 2)], value];
}

/** `policyId.assetNameHex` (or the bare 56+ hex unit) as a bundle key; undefined for ada. */
function parseAsset(text: string | undefined): Pick<VestedAsset, "policyId" | "assetName"> {
  if (text === undefined || text === "" || text === "lovelace") return { policyId: "", assetName: "" };
  const [policyId, assetName = ""] = text.includes(".") ? text.split(".") : [text.slice(0, 56), text.slice(56)];
  if (!/^[0-9a-f]{56}$/.test(policyId!) || !/^([0-9a-f]{2}){0,32}$/.test(assetName)) {
    throw new Error(`--asset must be <policyId>.<assetNameHex>, got "${text}"`);
  }
  return { policyId: policyId!, assetName };
}

const describeBundle = (bundle: VestedAsset[]) =>
  bundle
    .map((a) =>
      a.policyId === "" ? `${Number(a.total) / Number(ADA)} ADA` : `${a.total} ${a.policyId}.${a.assetName}`,
    )
    .join(" + ");

async function fund(argv: string[]): Promise<void> {
  const [args, assetFlag] = takeFlag(argv, "--asset");
  const [beneficiaryAddress, quantity, deadlineMin, vestingMin, graceMin] = args;
  if (!beneficiaryAddress || !quantity || !deadlineMin) {
    throw new Error(
      "usage: fund <beneficiary-addr> <quantity> <deadline-min> [vesting-min] [grace-min] [--asset <policyId.assetNameHex>]",
    );
  }
  if (!/^[1-9][0-9]*$/.test(quantity)) throw new Error("quantity must be a positive integer");
  const { contract, address } = await connect();
  const now = Date.now();
  const allocation = {
    campaignId: Buffer.from("vestdrop-cli").toString("hex"),
    funder: keyCredentialOf(address),
    beneficiary: keyCredentialOf(beneficiaryAddress),
    reward: [{ ...parseAsset(assetFlag), total: BigInt(quantity) }],
    vestingDuration: int(vestingMin, "vesting-min", 60) * MINUTE,
    recoveryGrace: int(graceMin, "grace-min", 24 * 60) * MINUTE,
    claimDeadline: now + int(deadlineMin, "deadline-min") * MINUTE,
  };
  const built = await contract.fund([allocation]);
  const txHash = await submit(built);
  const locked = contract.allocationValue(allocation);
  console.log(`Allocation of ${describeBundle(allocation.reward)} funded.`);
  console.log(`  fee on claim: ${describeBundle(feesOf(allocation.reward, contract.fee.bps)) || "none"}`);
  console.log(`  locked: ${Object.entries(locked).map(([u, q]) => `${q} ${u}`).join(", ")}`);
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

const DEPLOYED_JSON = "../deployed.json";

/**
 * Publish both validators as reference scripts at an unspendable address and
 * record the deployment in ../deployed.json. Public networks only. Skips when
 * the file already records this network and these hashes, unless --force.
 */
async function deploy(args: string[]): Promise<void> {
  const env = requireEnv();
  if (env.provider.kind === "yaci") throw new Error("deploy targets a public network: unset INDEXER_URL");
  const { contract, wallet, provider } = await createRewardAllocationFromEnv({ env });
  const allocationHash = scriptHash(contract.script);
  if (!args.includes("--force") && existsSync(DEPLOYED_JSON)) {
    const prev = JSON.parse(readFileSync(DEPLOYED_JSON, "utf-8")) as Deployment;
    if (prev.network === env.network && prev.validators.reward_allocation.hash === allocationHash) {
      console.log(`Already deployed on ${env.network} (${DEPLOYED_JSON}); pass --force to publish again.`);
      return;
    }
  }
  const builder = new TxBuilder({ network: await resolveNetwork(env, provider), provider });
  const lockAddress = builder.scriptAddress(REFERENCE_LOCK);
  const built = await builder.build(referenceScriptParts(contract.script, lockAddress), { payer: wallet });
  await built.sign();
  await built.submit();
  console.log(`Submitted ${built.txHash}; waiting for a block ...`);
  await built.awaitInclusion({ timeoutMs: 5 * 60_000 });
  const ref = (label: string) => {
    const o = built.outputs.find((u) => u.label === label);
    if (!o) throw new Error(`No ${label} output in the deploy transaction`);
    return `${o.txHash}#${o.outputIndex}`;
  };
  const deployment: Deployment = {
    network: env.network,
    deployedAt: new Date().toISOString(),
    referenceLockAddress: lockAddress,
    validators: {
      reward_allocation: {
        hash: allocationHash,
        address: contract.allocationAddress,
        ref: ref("reward_allocation"),
        parameters: {
          vesting_script: VESTING_SCRIPT_HASH,
          fee_address: contract.fee.address,
          fee_bps: contract.fee.bps,
        },
      },
      linear_vesting: {
        hash: VESTING_SCRIPT_HASH,
        address: contract.streamAddress,
        ref: ref("linear_vesting"),
      },
    },
    policyIds: [],
  };
  writeFileSync(DEPLOYED_JSON, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`Deployed on ${env.network}. tx: ${built.txHash}`);
  console.log(`  reward_allocation ${allocationHash}  ${deployment.validators.reward_allocation.ref}`);
  console.log(`  linear_vesting    ${VESTING_SCRIPT_HASH}  ${deployment.validators.linear_vesting.ref}`);
  console.log(`Wrote ${DEPLOYED_JSON}`);
}

/**
 * Mint `quantity` of a test token named `name` under a policy that only this
 * wallet's key can sign (a native script), to this wallet. For trying token
 * rewards on a devnet or a testnet.
 */
async function mintTestToken(args: string[]): Promise<void> {
  const [name, quantity] = args;
  if (!name || !quantity || !/^[1-9][0-9]*$/.test(quantity)) {
    throw new Error("usage: mint-test-token <name> <quantity>");
  }
  const { address, wallet, provider, env } = await connect();
  const keyHash = keyCredentialOf(address).hash;
  const policy: NativeScript = { type: "sig", keyHash };
  const policyId = resolveNativeScriptHash(policy);
  const assetName = stringToHex(name);
  const builder = new TxBuilder({ network: await resolveNetwork(env, provider), provider });
  const built = await builder.build(
    [
      mint.native({ script: policy, assets: { [assetName]: BigInt(quantity) } }),
      guard.pubKey({ keyHash }),
    ],
    { payer: wallet },
  );
  const txHash = await submit(built);
  console.log(`Minted ${quantity} ${name}. tx: ${txHash}`);
  console.log(`  asset: ${policyId}.${assetName}`);
  console.log(`Fund it with: fund <beneficiary-addr> <quantity> <deadline-min> --asset ${policyId}.${assetName}`);
}

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  status: () => status(),
  fund,
  claim,
  vest,
  cancel,
  reclaim,
  deploy,
  "mint-test-token": mintTestToken,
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
