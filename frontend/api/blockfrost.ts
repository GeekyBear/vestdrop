// Vercel function behind /blockfrost (rewrite in vercel.json): forwards chain
// queries and transaction submission to blockfrost.io or Demeter with the key
// from the project's environment variables (see src/proxy.ts).

import { forward } from "../src/proxy.js";

declare const process: { env: Record<string, string | undefined> };

export const GET = (request: Request): Promise<Response> => forward(request, process.env);
export const POST = (request: Request): Promise<Response> => forward(request, process.env);
