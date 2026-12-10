import { bundledBlueprint } from "./blueprint.generated.js";

// The CIP-57 blueprint produced by the on-chain build, inlined at build time
// from ../blueprint/plutus.json (scripts/bundle-blueprint.mjs), or null when
// none had been built. No Node-only dependencies.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of a CIP-57 blueprint. Only the fields this library reads are named;
 * the index signatures tolerate the rest of a real plutus.json.
 */
export type Blueprint = {
  validators: {
    title: string;
    compiledCode: string;
    hash?: string;
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * Compiled code of the validator whose title ends in `<validator>.<purpose>`,
 * e.g. "reward_allocation.spend" (Aiken prefixes the module name).
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}
