// The /blockfrost proxy of the hosted build (Vercel function in
// api/blockfrost.ts), the counterpart of the Vite dev/preview proxy in
// vite.config.ts: same upstream (src/provider.ts), same path rewrite
// (/blockfrost/<path> → <upstream>/api/v0/<path>). The key is read from the
// server environment and never reaches the browser.
//
// Imports carry a .js extension: the function runs as Node ESM.

import { resolveNetwork, resolveUpstream } from "./provider.js";

/** Methods the browser needs: queries (GET) and tx submit/evaluate (POST). */
const METHODS = new Set(["GET", "POST"]);

/** Request headers forwarded upstream; everything else (cookies, host, ...) is dropped. */
const REQUEST_HEADERS = ["content-type", "accept"];

/** Response headers passed back to the browser. */
const RESPONSE_HEADERS = ["content-type"];

/**
 * The upstream path of a proxied request. The rewrite in vercel.json passes it
 * as the `path` query parameter; a request that still carries its original
 * pathname (/blockfrost/... or /api/blockfrost/...) works too. Every other
 * query parameter (paging) is kept. Returns null for a path that tries to
 * leave /api/v0.
 */
export function upstreamPath(requestUrl: string): string | null {
  const url = new URL(requestUrl);
  const fromQuery = url.searchParams.get("path");
  url.searchParams.delete("path");
  const raw = fromQuery ?? url.pathname.replace(/^\/(api\/)?blockfrost\/?/, "");
  const segments = raw.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === "." || s === ".." || s.includes("\\") || /%2e|%2f|%5c/i.test(s))) {
    return null;
  }
  const query = url.searchParams.toString();
  return `/api/v0/${segments.join("/")}${query ? `?${query}` : ""}`;
}

const text = (status: number, message: string): Response =>
  new Response(JSON.stringify({ status_code: status, message }), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Forward one browser request to the Blockfrost-compatible upstream. */
export async function forward(
  request: Request,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (!METHODS.has(request.method)) return text(405, "method not allowed");
  const upstream = resolveUpstream(env, resolveNetwork(env.CARDANO_NETWORK));
  if (!upstream.source) {
    return text(503, "no provider key configured (BLOCKFROST_PROJECT_ID or DEMETER_API_KEY)");
  }
  const path = upstreamPath(request.url);
  if (!path) return text(400, "invalid path");

  const headers = new Headers(upstream.headers);
  for (const name of REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const body = request.method === "POST" ? await request.arrayBuffer() : undefined;

  let response: Response;
  try {
    response = await fetchImpl(`${upstream.target}${path}`, { method: request.method, headers, body });
  } catch {
    return text(502, "upstream unreachable");
  }
  const out = new Headers({ "cache-control": "no-store" });
  for (const name of RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(await response.arrayBuffer(), { status: response.status, headers: out });
}
