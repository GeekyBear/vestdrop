// Library entry point: the framework-agnostic core, importable from a backend
// or a frontend:
//
//   import { RewardAllocationContract, fundParts } from "vestdrop-off-chain";
//
// Node-only helpers (environment, wallet from a mnemonic) live behind the
// "vestdrop-off-chain/node" subpath so they never reach a browser bundle.
export * from "./allocation.js";
export * from "./blueprint.js";
export * from "./deploy.js";
export * from "./protocol.js";
