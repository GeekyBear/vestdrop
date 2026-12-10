import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The browser never sees the Demeter key: it calls /blockfrost on this server,
// which forwards to Demeter's Blockfrost-compatible API with the key in the
// hostname. Same proxy for `vite` (dev) and `vite preview` (built bundle).
//
// CARDANO_NETWORK comes from the shared root .env (the connection seam);
// DEMETER_API_KEY from frontend/.env.local (gitignored), or the environment.
// A CIP-30 browser wallet cannot reach a local devnet, so INDEXER_URL is not
// used here: this frontend always targets the public network.

const NETWORKS = ["preview", "preprod", "mainnet"] as const;
type Network = (typeof NETWORKS)[number];

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, "..", ""), ...loadEnv(mode, ".", ""), ...process.env };
  const requested = (env.CARDANO_NETWORK ?? "preprod").trim();
  const network: Network = (NETWORKS as readonly string[]).includes(requested)
    ? (requested as Network)
    : "preprod";
  const apiKey = (env.DEMETER_API_KEY ?? "").trim();
  if (!apiKey) {
    console.warn(
      "\n  DEMETER_API_KEY is not set (frontend/.env.local): chain queries will fail.\n",
    );
  }
  const target = `https://${apiKey || "missing-key"}.cardano-${network}.blockfrost-m1.demeter.run`;
  const proxy = {
    "/blockfrost": {
      target,
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/blockfrost/, "/api/v0"),
    },
  };

  return {
    plugins: [
      react(),
      // Mesh and @cardano-sdk use Buffer, process and friends.
      nodePolyfills({ globals: { Buffer: true, process: true, global: true } }),
    ],
    define: {
      __CARDANO_NETWORK__: JSON.stringify(network),
    },
    resolve: {
      // vestdrop-off-chain is linked from ../off-chain and has its own
      // node_modules; one copy of each shared library keeps classes and
      // caches consistent.
      dedupe: ["@meshsdk/core", "@meshsdk/core-cst", "@meshsdk/common", "@contracts-library/meshjs"],
      preserveSymlinks: false,
    },
    optimizeDeps: {
      include: ["vestdrop-off-chain"],
    },
    build: {
      target: "es2022",
      commonjsOptions: { include: [/off-chain/, /node_modules/] },
    },
    server: { proxy },
    preview: { proxy },
  };
});
