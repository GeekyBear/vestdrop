# vestdrop

## Vested reward campaigns on Cardano

Incentives that do not turn into immediate sell pressure.

Ezequiel D. Sanchez ([@GeekyBear](https://github.com/GeekyBear)) · Cardano DevX Hackathon 2026

[github.com/GeekyBear/vestdrop](https://github.com/GeekyBear/vestdrop) · live on preprod: [vestdrop-delta.vercel.app](https://vestdrop-delta.vercel.app)

---

## The problem

Protocols and DAOs pay for growth with reward campaigns: liquidity mining,
retroactive airdrops, contributor and ambassador rewards, usually in their
own token.

- **Paid as a lump sum, rewards get dumped.** Farmers claim and sell on day
  one; the campaign buys volume, not users.
- **Vesting today means custom work.** Each team writes its own scripts, or
  hands the treasury to a custodial distributor.
- **Unclaimed rewards are lost or stuck.** Sending to every address upfront
  pays inactive wallets; a claim contract without a deadline locks the funds.

---

## Why now

**Cardano is about to spend on incentives.** The PRIME program, ratified by
on-chain governance, releases **120M ADA** from the treasury over 12 months
to grow Cardano DeFi TVL from about USD 90M to about USD 290M, with a
milestone-gated phase of incentive and capital deployment.

**The tooling is the gap.** AlphaGrowth's DeFi audit for PRIME scored
Cardano **51.3 / 100**, against Ethereum **96.3** and Sui **72.3** under the
same framework.

Every team that receives incentive funds needs a way to distribute them that
does not dump the token. vestdrop is that building block, and it reuses the
vesting contract IOG already ships in ContractsLibrary.

---

## The solution

```
 Funder ── Fund (one tx, N allocations) ──▶ allocation ── Claim (beneficiary, before the deadline) ──▶ vesting stream
                                               │                       └── 0.25% fee ──▶ treasury        │
   ◀── Reclaim (after the deadline) ───────────┘        Withdraw (beneficiary, vested part, any time) ◀──┤
   ◀── Recover (after the stream's recovery time) ────────────────────────────────────────────────────────┘
```

- **Any reward:** ada, the project's own token, or both, vested together.
- **The beneficiary chooses when to claim; the reward always vests.** A claim
  turns the allocation into a ContractsLibrary linear vesting stream.
- **Nothing is lost.** Unclaimed allocations go back to the funder after the
  deadline, free of charge; so does what a beneficiary leaves in a stream.
- **Non-custodial and independent.** One UTxO per beneficiary: no shared
  state, no operator. Funder and beneficiary can be a key or a script
  (multisig, DAO treasury).

---

## Who pays

**Protocols and DAOs that run incentive campaigns** on Cardano:

- DEXs and lending protocols running liquidity-mining programs
- Projects distributing retroactive airdrops to early users
- DAOs and foundations paying contributors, grantees and ambassadors
- Teams receiving PRIME, Catalyst or treasury incentive budgets

The funder pays, and only for rewards that reach users. Beneficiaries pay
their own transaction fees, nothing else.

---

## Business model

**25 bps (0.25 %) of every claimed reward asset, enforced on-chain.**

- The fee and its treasury address are parameters of the validator, part of
  its hash: no claim of this deployment can skip it.
- **Success-based:** charged on Claim only. Unclaimed rewards go back to the
  funder with no fee.
- **A floor per claim:** the fee output carries at least its min-ada
  (~1.2 ada), pre-paid by the funder as a deposit.
- **SaaS tier**, the recurring revenue: campaign pages, eligibility lists,
  claim analytics, large (Merkle) campaigns.

| Benchmark | Pricing |
|---|---|
| Streamflow (Solana) | 0.19 % service fee; 1.70 % on airdrop clawback |
| Sablier (EVM, Solana) | ~USD 2 per airdrop claim |
| Magna | dashboard from USD 100–500 / month |

---

## Path to profitability

All figures are **assumptions for illustration**, not forecasts. ADA at
USD 0.16.

| Annual cost (assumed) | |
|---|---|
| One full-time developer | USD 60,000 |
| Hosting and chain provider (Vercel, Blockfrost) | USD 3,000 |
| **Total** | **USD 63,000** |
| External audit (one-off, to be grant-funded) | ~USD 30,000 |

Break-even on the fee alone: 63,000 × 400 = **USD 25M claimed per year**.

| Hypothetical year | Claimed volume (25 bps) | Claims (≥ 1.2 ada floor) | SaaS (USD 300 / mo) | Revenue |
|---|---|---|---|---|
| Conservative | USD 5M → 12,500 | 20,000 → 3,840 | 5 teams → 18,000 | **USD 34,340** |
| Base | USD 20M → 50,000 | 100,000 → 19,200 | 10 teams → 36,000 | **USD 105,200** |

Grants (PRIME RFPs, Catalyst) fund the audit and the path to mainnet.

---

## What is built

| | |
|---|---|
| On-chain | `reward_allocation` validator (Aiken): token bundles + on-chain fee. **96 tests**: one reject case per rule (A1–A6, B1–B2), property tests, CBOR vectors shared with the off-chain code |
| Vesting | ContractsLibrary `linear_vesting`, **unmodified**: byte-identical hash `22de5b9b…8bb1` |
| Off-chain | MeshJS library and CLI: Fund, Claim, Reclaim, Withdraw, Recover, mint a test token, deploy |
| Frontend | Vite + React dApp, any CIP-30 wallet, ada or token rewards, **hosted on Vercel** against preprod |
| End-to-end | Yaci DevKit devnet in `just test`: full lifecycle, a token campaign with the fee in both assets, 100-allocation batches |
| Deployment | Both validators on **preprod** as reference scripts (`deployed.json`) |
| Base | Scaffolded with **cardano-init**; vesting from **ContractsLibrary** |

---

## Demo on preprod

Every transaction type, against the deployed scripts
(`preprod.cardanoscan.io/transaction/<hash>`):

| Step | Via | Transaction |
|---|---|---|
| Deploy reference scripts | `just deploy-preprod` | `026ac3ba…6e5b` |
| Fund (100,000 VESTDROP) | CLI | `234cb44a…2513` |
| Claim → stream, fee 250 VESTDROP | CLI | `c6cf3c20…3a87` |
| Reclaim after the deadline | CLI | `ac03123a…8cd3` |
| Recover a stream | CLI | `0efdeb0d…3c9b` |
| Fund (4,321 VESTDROP) | hosted dApp | `3f9d0779…2322` |
| Claim → stream, fee 10 VESTDROP | hosted dApp | `e9272252…acd5` |
| Withdraw vested part | hosted dApp | `e970fed9…2dd3` |

Script hashes: `reward_allocation` `34ed86ec…41e2`, `linear_vesting`
`22de5b9b…8bb1`. Full list and links in the README.

---

## Security

Documented rule by rule in `SECURITY.md`, against the specification in
`spec/reward-allocation.md`:

- **The reward always vests**: a claim must create a stream holding every
  reward asset, with a datum rebuilt field by field on-chain.
- **The fee cannot be skipped or reused**: one output at the treasury
  address, tagged with the spent allocation's output reference.
- **Double satisfaction**: one allocation input per claim, counted by payment
  credential; an output that recreates an input does not count as the stream.
- **Time**: the deadline is checked against the validity range's upper bound,
  the reclaim against its lower bound; a stream cannot be backdated.

Internal review done and fixed. No external audit yet: required before
mainnet.

---

## Roadmap

1. **Use the reference scripts** in every transaction: smaller, cheaper txs.
2. **Large campaigns**: eligibility in a Merkle Patricia Forestry, allocations
   created lazily, for tens of thousands of beneficiaries.
3. **Cliff and custom schedules** on top of ContractsLibrary.
4. **DAO funders in the dApp**: script credentials in the UI; multi-asset
   bundles in the form.
5. **Campaign pages and analytics** (the SaaS tier).
6. **External audit** (grant-funded), then **mainnet**.

**vestdrop**: rewards that build users, not sell pressure.
