// Which Blockfrost-compatible API the /blockfrost proxy of vite.config.ts
// forwards to. Runs on the dev/preview server only: the key never reaches the
// browser bundle.
//
// - BLOCKFROST_PROJECT_ID: a blockfrost.io project id for the network, sent in
//   the `project_id` header.
// - DEMETER_API_KEY: a Demeter key for the network, carried in the hostname.
//
// If both are set, BLOCKFROST_PROJECT_ID wins.

export const NETWORKS = ["preview", "preprod", "mainnet"] as const;
export type Network = (typeof NETWORKS)[number];

export interface Upstream {
  /** Origin the proxy forwards to; requests go to `${target}/api/v0/...`. */
  target: string;
  /** Headers added to every forwarded request. */
  headers: Record<string, string>;
  /** Which key was used, or null when none is set (queries will fail). */
  source: "BLOCKFROST_PROJECT_ID" | "DEMETER_API_KEY" | null;
}

export function resolveNetwork(value: string | undefined): Network {
  const requested = (value ?? "preprod").trim();
  return (NETWORKS as readonly string[]).includes(requested) ? (requested as Network) : "preprod";
}

export function resolveUpstream(
  env: Record<string, string | undefined>,
  network: Network,
): Upstream {
  const projectId = (env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (projectId) {
    return {
      target: `https://cardano-${network}.blockfrost.io`,
      headers: { project_id: projectId },
      source: "BLOCKFROST_PROJECT_ID",
    };
  }
  const demeterKey = (env.DEMETER_API_KEY ?? "").trim();
  return {
    target: `https://${demeterKey || "missing-key"}.cardano-${network}.blockfrost-m1.demeter.run`,
    headers: {},
    source: demeterKey ? "DEMETER_API_KEY" : null,
  };
}
