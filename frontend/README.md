# frontend — vestdrop dApp

A browser app for reward campaigns on the public network set by
`CARDANO_NETWORK` in the root `.env` (preprod). Connect a CIP-30
wallet (Lace, Eternl, …) switched to that network.

- **New campaign** (funder): one `address ada` per line, a claim deadline, a
  vesting duration and a recovery grace. Builds a Fund transaction with
  `RewardAllocationContract.fund`.
- **My rewards** (beneficiary): allocations to this wallet's key credential,
  with a **Claim** button until the deadline, and the vesting streams paying
  it, with **Withdraw** (vesting `Claim`).
- **Funded by me** (funder): unclaimed allocations, with **Reclaim** after the
  deadline, and the streams created from them, with **Recover** (vesting
  `Cancel`) after their recovery time.

Everything goes through the off-chain library (`vestdrop-off-chain`, linked
from `../off-chain`); the wallet is passed to it as a raw CIP-30 api.

## Run

```bash
cp .env.example .env.local     # set BLOCKFROST_PROJECT_ID or DEMETER_API_KEY for CARDANO_NETWORK
just frontend                  # from the repo root (= just -f frontend/Justfile dev), http://localhost:5173
```

`just -f frontend/Justfile serve` builds and serves the production bundle on
<http://localhost:4173>.

## How it reaches the chain

The browser calls `/blockfrost/...` on the Vite server, which forwards to a
Blockfrost-compatible API with the key from `.env.local`
([`src/provider.ts`](src/provider.ts)):

| Key | Forwards to |
|---|---|
| `BLOCKFROST_PROJECT_ID` (wins if both are set) | `https://cardano-<network>.blockfrost.io/api/v0/*`, key in the `project_id` header |
| `DEMETER_API_KEY` | `https://<key>.cardano-<network>.blockfrost-m1.demeter.run/api/v0/*` |

The key never reaches the bundle.

## Hosted on Vercel

<https://vestdrop-delta.vercel.app> serves the built bundle; `/blockfrost/*`
is rewritten ([`vercel.json`](vercel.json)) to a Vercel function,
[`api/blockfrost.ts`](api/blockfrost.ts), which does the same mapping
([`src/proxy.ts`](src/proxy.ts)) with the key from the project's environment
variables (`DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID`, and
`CARDANO_NETWORK`, default `preprod`). It forwards GET and POST only, drops
the browser's cookies and other headers, and refuses paths outside `/api/v0`.

```bash
npx vercel login && (cd frontend && npx vercel link)    # once
npx vercel env add DEMETER_API_KEY production           # once, in frontend/
just build                                              # the bundle needs blueprint/plutus.json
just -f frontend/Justfile deploy-vercel                 # vercel build + deploy --prebuilt --prod
```

The bundle is built locally and uploaded prebuilt: it carries the blueprint,
and building that needs Aiken, which Vercel's build image does not have.

A browser wallet cannot reach a local devnet, so `INDEXER_URL` is ignored here.

## What it shows, and what to trust

Lists are built from every UTxO at the allocation address and at the shared
linear vesting address, filtered by this wallet's payment key credential.
Anyone can create an allocation with any campaign name (spec: threat model),
so each row links to its funding transaction. Script credentials (multisig,
DAO) are not supported by the UI; the library supports them.

The stream's "Withdraw" amount is an estimate at the wall clock; the
transaction computes it at the chain tip, which trails by up to a minute on
preview.
