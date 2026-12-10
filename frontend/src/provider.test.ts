import { describe, expect, it } from "vitest";
import { resolveNetwork, resolveUpstream } from "./provider";

describe("resolveNetwork", () => {
  it("defaults to preprod when unset or invalid", () => {
    expect(resolveNetwork(undefined)).toBe("preprod");
    expect(resolveNetwork("testnet")).toBe("preprod");
    expect(resolveNetwork(" preview ")).toBe("preview");
  });
});

describe("resolveUpstream", () => {
  it("uses a blockfrost.io project id in the project_id header", () => {
    expect(resolveUpstream({ BLOCKFROST_PROJECT_ID: " preprodAbc " }, "preprod")).toEqual({
      target: "https://cardano-preprod.blockfrost.io",
      headers: { project_id: "preprodAbc" },
      source: "BLOCKFROST_PROJECT_ID",
    });
  });

  it("uses a Demeter key in the hostname", () => {
    expect(resolveUpstream({ DEMETER_API_KEY: "dmtr123" }, "preview")).toEqual({
      target: "https://dmtr123.cardano-preview.blockfrost-m1.demeter.run",
      headers: {},
      source: "DEMETER_API_KEY",
    });
  });

  it("prefers the Blockfrost project id when both are set", () => {
    const up = resolveUpstream({ BLOCKFROST_PROJECT_ID: "bf", DEMETER_API_KEY: "dm" }, "mainnet");
    expect(up.target).toBe("https://cardano-mainnet.blockfrost.io");
    expect(up.source).toBe("BLOCKFROST_PROJECT_ID");
  });

  it("reports a missing key", () => {
    expect(resolveUpstream({ DEMETER_API_KEY: "  " }, "preprod").source).toBeNull();
  });
});
