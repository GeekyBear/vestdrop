# vestdrop

## Vested reward campaigns on Cardano

Incentives that do not turn into immediate sell pressure.

Ezequiel D. Sanchez ([@GeekyBear](https://github.com/GeekyBear)) · Cardano DevX Hackathon 2026

[github.com/GeekyBear/vestdrop](https://github.com/GeekyBear/vestdrop)

---

## The problem

Protocols and DAOs pay for growth with reward campaigns: liquidity mining,
retroactive airdrops, contributor and ambassador rewards.

- **Paid as a lump sum, rewards get dumped.** Farmers claim and sell on day
  one; the campaign buys volume, not users.
- **Vesting today means custom work.** Each team writes its own scripts, or
  hands the treasury to a custodial distributor.
- **Unclaimed rewards are lost or stuck.** Sending to every address upfront
  pays inactive wallets; a claim contract without a deadline locks the funds.

---

## Why now

The AlphaGrowth DeFi audit, the framing set at this hackathon's kickoff:

| | Score |
|---|---|
| Ethereum, overall | **96.3** / 100 |
| Cardano, overall | **51.3** / 100 |
| Cardano, *Incentives & Points* | **28.8**, the largest gap measured |

Cardano DeFi needs incentive tooling that teams can adopt without writing
validators. vestdrop is that building block, and it reuses the vesting
contract IOG already ships in ContractsLibrary.

---

## The solution

```
 Funder ── Fund (one tx, N allocations) ──▶ allocation ── Claim (beneficiary, before the deadline) ──▶ vesting stream
                                               │                                                          │
   ◀── Reclaim (after the deadline) ───────────┘        Withdraw (beneficiary, vested part, any time) ◀──┤
   ◀── Recover (after the stream's recovery time) ────────────────────────────────────────────────────────┘
```

- **The beneficiary chooses when to claim; the reward always vests.** A claim
  turns the allocation into a ContractsLibrary linear vesting stream.
- **Nothing is lost.** Unclaimed allocations go back to the funder after the
  deadline; so does what a beneficiary leaves in a stream after its recovery
  time.
- **Non-custodial and independent.** One UTxO per beneficiary: no shared
  state, no contention, no operator. Claims compose with other protocols in
  the same transaction.
- **DAO-ready on-chain.** Funder and beneficiary can be a key or a script
  (multisig, DAO treasury, smart wallet).

---

## Who pays

**Protocols and DAOs that run incentive campaigns** on Cardano:

- DEXs and lending protocols running liquidity-mining programs
- Projects distributing retroactive airdrops to early users
- DAOs and foundations paying contributors, grantees and ambassadors

The funder pays to run the campaign. Beneficiaries pay only their own
transaction fees, so the claim flow stays free of friction.

---

## Business model

**A fee in basis points on the total distributed, charged when the campaign
is funded.**

| Campaign size | Fee at 25 bps (0.25%) |
|---|---|
| 100,000 ADA | 250 ADA |
| 1,000,000 ADA | 2,500 ADA |
| 10,000,000 ADA | 25,000 ADA |

- The fee will be one extra output in the Fund transaction that the vestdrop app
  and SDK build (not implemented yet). Fund has no validator, so the fee is a property of the
  product, not of the protocol: the contracts stay open and free to use.
- What funders pay for: a campaign page, eligibility lists, claim analytics,
  and support for large campaigns (Merkle eligibility, token rewards).
- 25 bps is an opening figure, to be validated with the first funders, with
  lower rates for large campaigns.

---

## What is built

| | |
|---|---|
| On-chain | `reward_allocation` validator (Aiken), **62 tests**: one reject case per rule, property tests, a CBOR vector shared with the off-chain code |
| Vesting | ContractsLibrary `linear_vesting`, **unmodified**: byte-identical hash `22de5b9b…8bb1` |
| Off-chain | MeshJS library and CLI: Fund, Claim, Reclaim, Withdraw, Recover, deploy |
| Frontend | Vite + React dApp with any CIP-30 wallet, against preprod |
| End-to-end | Yaci DevKit devnet in `just test`: full lifecycle, a 3-beneficiary campaign, a 100-allocation Fund and Reclaim |
| Deployment | Both validators on **preprod** as reference scripts (`deployed.json`) |
| Base | Scaffolded with **cardano-init**; vesting from **ContractsLibrary** |

---

## Demo on preprod

Every transaction type, run against the deployed scripts
(`preprod.cardanoscan.io/transaction/<hash>`):

| Step | Via | Transaction |
|---|---|---|
| Deploy reference scripts | `just deploy-preprod` | `1da8a141…77fe` |
| Fund | dApp | `d41baa39…0840` |
| Claim → vesting stream | dApp | `aed4209e…d05d` |
| Withdraw vested part | dApp | `672ecb8a…425e` |
| Reclaim after the deadline | CLI | `9b648c1b…c948` |
| Recover a stream | CLI | `39e41ffd…f208` |

Script hashes: `reward_allocation` `585313fc…bcb1`, `linear_vesting`
`22de5b9b…8bb1`. Full hashes and links in the README.

---

## Security

Documented rule by rule in `SECURITY.md`, against the specification in
`spec/reward-allocation.md`:

- **The reward always vests**: a claim must create a stream with at least the
  allocated amount and a datum rebuilt field by field on-chain.
- **Double satisfaction**: one allocation input per claim, counted by payment
  credential; an output that recreates an input of the same transaction does
  not count as the stream.
- **Time**: the claim deadline is checked against the validity range's upper
  bound, the reclaim against its lower bound; the stream starts no earlier
  than the claim's upper bound, so it cannot be backdated.
- **Reclaim constrains no outputs**: after the deadline only the funder has a
  claim, and the funder authorizes it.

Internal review done and fixed. No external audit yet: required before
mainnet.

---

## Roadmap

1. **Use the reference scripts** in every transaction: smaller, cheaper txs.
2. **Native-token rewards**: multi-asset allocations and streams.
3. **Large campaigns**: eligibility in a Merkle Patricia Forestry, allocations
   created lazily, for tens of thousands of beneficiaries.
4. **Cliff and custom schedules** on top of ContractsLibrary.
5. **DAO funders in the dApp**: script credentials in the UI.
6. **Hosted app**, campaign pages and analytics; **external audit**;
   **mainnet**.

**vestdrop**: rewards that build users, not sell pressure.
