import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { resolveNetwork, resolveUpstream } from "./src/provider";

// The browser never sees the provider key: it calls /blockfrost on this server,
// which forwards to a Blockfrost-compatible API (blockfrost.io or Demeter, see
// src/provider.ts). Same proxy for `vite` (dev) and `vite preview` (built bundle).
//
// CARDANO_NETWORK comes from the shared root .env (the connection seam);
// BLOCKFROST_PROJECT_ID or DEMETER_API_KEY from frontend/.env.local
// (gitignored), or the environment.
// A CIP-30 browser wallet cannot reach a local devnet, so INDEXER_URL is not
// used here: this frontend always targets the public network.

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, "..", ""), ...loadEnv(mode, ".", ""), ...process.env };
  const network = resolveNetwork(env.CARDANO_NETWORK);
  const upstream = resolveUpstream(env, network);
  if (!upstream.source) {
    console.warn(
      "\n  Neither BLOCKFROST_PROJECT_ID nor DEMETER_API_KEY is set (frontend/.env.local): chain queries will fail.\n",
    );
  }
  const proxy = {
    "/blockfrost": {
      target: upstream.target,
      headers: upstream.headers,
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
