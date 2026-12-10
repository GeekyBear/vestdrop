import { describe, expect, it, vi } from "vitest";
import { forward, upstreamPath } from "./proxy";

describe("upstreamPath", () => {
  it("takes the path from the rewrite's query parameter and keeps the rest", () => {
    expect(upstreamPath("https://x.app/api/blockfrost?path=addresses/addr_test1q/utxos&page=2")).toBe(
      "/api/v0/addresses/addr_test1q/utxos?page=2",
    );
  });

  it("falls back to the original pathname", () => {
    expect(upstreamPath("https://x.app/blockfrost/blocks/latest")).toBe("/api/v0/blocks/latest");
    expect(upstreamPath("https://x.app/api/blockfrost/tx/submit")).toBe("/api/v0/tx/submit");
  });

  it("refuses paths that leave /api/v0", () => {
    expect(upstreamPath("https://x.app/api/blockfrost?path=../../admin")).toBeNull();
    expect(upstreamPath("https://x.app/api/blockfrost?path=a/%252e%252e/b")).toBeNull();
  });
});

describe("forward", () => {
  const env = { CARDANO_NETWORK: "preprod", BLOCKFROST_PROJECT_ID: "preprodKey" };

  it("adds the key upstream and drops browser headers", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"slot":1}', { status: 200, headers: { "content-type": "application/json", "set-cookie": "x=1" } }));
    const res = await forward(
      new Request("https://x.app/api/blockfrost?path=blocks/latest", { headers: { cookie: "s=1", accept: "application/json" } }),
      env,
      fetchImpl as unknown as typeof fetch,
    );
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://cardano-preprod.blockfrost.io/api/v0/blocks/latest");
    const sent = init.headers as Headers;
    expect(sent.get("project_id")).toBe("preprodKey");
    expect(sent.get("accept")).toBe("application/json");
    expect(sent.get("cookie")).toBeNull();
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ slot: 1 });
  });

  it("forwards a submitted transaction's bytes", async () => {
    const fetchImpl = vi.fn(async () => new Response('"abcd"', { status: 200 }));
    const tx = new Uint8Array([0x84, 0xa4, 0x00]);
    await forward(
      new Request("https://x.app/api/blockfrost?path=tx/submit", { method: "POST", body: tx, headers: { "content-type": "application/cbor" } }),
      { DEMETER_API_KEY: "dmtr" },
      fetchImpl as unknown as typeof fetch,
    );
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://dmtr.cardano-preprod.blockfrost-m1.demeter.run/api/v0/tx/submit");
    expect(init.method).toBe("POST");
    expect((init.headers as Headers).get("content-type")).toBe("application/cbor");
    expect(new Uint8Array(init.body as ArrayBuffer)).toEqual(tx);
  });

  it("passes upstream errors through", async () => {
    const fetchImpl = vi.fn(async () => new Response('{"status_code":404}', { status: 404 }));
    const res = await forward(new Request("https://x.app/blockfrost/txs/ff"), env, fetchImpl as unknown as typeof fetch);
    expect(res.status).toBe(404);
  });

  it("refuses without a key, with another method, or with a bad path", async () => {
    const fetchImpl = vi.fn();
    const f = fetchImpl as unknown as typeof fetch;
    expect((await forward(new Request("https://x.app/blockfrost/blocks/latest"), {}, f)).status).toBe(503);
    expect((await forward(new Request("https://x.app/blockfrost/x", { method: "DELETE" }), env, f)).status).toBe(405);
    expect((await forward(new Request("https://x.app/api/blockfrost?path=../x"), env, f)).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
