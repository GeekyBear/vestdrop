import { TxBuilder } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { allocationScript, VESTING_SCRIPT_HASH } from "./allocation.js";
import { bundledBlueprint, hasBundledBlueprint } from "./blueprint.js";
import { REFERENCE_LOCK, referenceScriptParts, scriptHash } from "./deploy.js";
import { DEVNET_FEE } from "./protocol.js";

describe("deploy", () => {
  it("parks reference scripts at a script address", () => {
    const address = new TxBuilder({ network: "preprod" }).scriptAddress(REFERENCE_LOCK);
    expect(address).toMatch(/^addr_test1w/);
  });

  it.runIf(hasBundledBlueprint())("publishes both validators, min-ada left to the build", () => {
    const script = allocationScript(bundledBlueprint!, DEVNET_FEE);
    const lock = new TxBuilder({ network: "preprod" }).scriptAddress(REFERENCE_LOCK);
    const parts = referenceScriptParts(script, lock);
    const json = JSON.stringify(parts, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(parts).toHaveLength(2);
    expect(json).toContain("reward_allocation");
    expect(json).toContain("linear_vesting");
    expect(json).not.toContain("lovelace");
    expect(scriptHash(script)).not.toBe(VESTING_SCRIPT_HASH);
  });
});
