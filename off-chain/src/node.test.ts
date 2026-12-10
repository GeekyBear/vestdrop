import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "./node";

const KEYS = ["CARDANO_NETWORK", "INDEXER_URL", "YACI_ADMIN_URL", "BLOCKFROST_PROJECT_ID", "DEMETER_API_KEY", "MNEMONIC"];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.MNEMONIC = "word ".repeat(24).trim();
  process.env.CARDANO_NETWORK = "preprod";
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// No env files: only process.env.
const load = () => loadEnv([]);

describe("loadEnv provider selection", () => {
  it("uses a blockfrost.io project id", () => {
    process.env.BLOCKFROST_PROJECT_ID = "preprodAbc123";
    const r = load();
    expect(r.ok && r.env.provider).toEqual({ kind: "blockfrost", projectId: "preprodAbc123" });
  });

  it("prefers the project id over a Demeter key", () => {
    process.env.BLOCKFROST_PROJECT_ID = "preprodAbc123";
    process.env.DEMETER_API_KEY = "dmtr";
    const r = load();
    expect(r.ok && r.env.provider).toEqual({ kind: "blockfrost", projectId: "preprodAbc123" });
  });

  it("refuses a project id for another network", () => {
    process.env.BLOCKFROST_PROJECT_ID = "previewAbc123";
    const r = load();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.missing.join()).toMatch(/BLOCKFROST_PROJECT_ID for preprod/);
  });

  it("falls back to Demeter", () => {
    process.env.DEMETER_API_KEY = "dmtr";
    const r = load();
    expect(r.ok && r.env.provider).toEqual({
      kind: "blockfrost",
      url: "https://dmtr.cardano-preprod.blockfrost-m1.demeter.run/api/v0",
    });
  });

  it("asks for a key when none is set", () => {
    const r = load();
    expect(!r.ok && r.missing.join()).toMatch(/BLOCKFROST_PROJECT_ID or DEMETER_API_KEY/);
  });

  it("lets a local devnet win", () => {
    process.env.INDEXER_URL = "http://localhost:8080/api/v1";
    process.env.BLOCKFROST_PROJECT_ID = "preprodAbc123";
    const r = load();
    expect(r.ok && r.env.provider.kind).toBe("yaci");
  });
});
