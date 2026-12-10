# Security

vestdrop runs on preprod only. It has **not been audited externally**; an
external audit is required before any mainnet deployment. This document
explains what the `reward_allocation` validator enforces, why, and what it
leaves to off-chain code and to users. The normative rules are in
[`spec/reward-allocation.md`](spec/reward-allocation.md); the rule names
(A1–A5, B1–B2) refer to it.

`linear_vesting` is the ContractsLibrary reference validator, used unmodified
(hash `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`). Its
security is that of ContractsLibrary v0.2.0 and is not re-argued here.

## Reporting a vulnerability

Please report it privately to the maintainer through GitHub
([@GeekyBear](https://github.com/GeekyBear)) rather than in a public issue.

## What the validator enforces

### Only the beneficiary claims, only the funder reclaims (A1, B1)

Claim requires the allocation's `beneficiary` to authorize the transaction,
Reclaim its `funder`. Authorization is ContractsLibrary's
`authorization.is_authorized`, the same rule the vesting validator uses: a key
credential must sign (`extra_signatories`), a script credential must be
invoked through a withdrawal in the same transaction (the withdraw-0 pattern).
Script evaluation does not check signatures, so a claim by the wrong key may
build and evaluate successfully off-chain; the node refuses it at submission.
The devnet tests check exactly that.

### The reward always vests (A5)

A claim must create an output at the `linear_vesting` address (no stake
credential, no reference script) with at least `amount` lovelace and an
inline datum **equal as Data** to the stream the allocation promises:
beneficiary, locker = funder, a single ada entry with `total = amount`,
`end_time = start_time + vesting_duration`, `recovery_time = end_time +
recovery_grace`. The validator reads `start_time` from the output and rebuilds
the whole datum, so no field can be added, dropped, reordered or changed. The
beneficiary cannot shorten the schedule, change the locker, or put the reward
anywhere else.

### The stream cannot be backdated (A3, A5)

On-chain time comes only from the validity range. A claim needs a finite upper
bound `hi <= claim_deadline` (A3), and the stream must start at `s` with
`hi <= s <= claim_deadline` (A5). Since the transaction is included before
`hi`, the stream starts no earlier than the latest possible inclusion time:
the beneficiary cannot pick an `s` in the past to make part of the reward
vested on arrival. The off-chain builder sets `s = hi`, rounded down to a slot
start, so the stream starts exactly when the claim stops being valid.

"Has not passed yet" is always checked against the upper bound and "has
passed" against the lower bound. Reclaim needs a finite lower bound
`lo > claim_deadline` (B2). Claims stop at the deadline and reclaims start
after it, so no transaction can do both to the same allocation.

### No double satisfaction (A2, A5)

Double satisfaction is one output being counted by two validators that each
think it was created for them.

- **Two allocations, one stream.** A2 requires exactly one input under the
  script's payment credential, so one claim spends one allocation. The count
  is by payment credential, not by full address: an attacker cannot hold two
  allocations at the same script under different stake credentials and
  satisfy both with one stream.
- **An allocation and a stream continuation.** A vesting `Claim` recreates
  the stream with the same address and datum. If the beneficiary already held
  a not-yet-started stream with the same datum (same funder, amount, duration,
  grace and start), they could spend it next to the allocation, recreate it
  once, and let that single output satisfy both `linear_vesting` and A5,
  taking the allocation's `amount` at once. The last clause of A5 rejects any
  output whose address and datum match an input of the transaction. This is
  conservative: it also rejects a claim that provides a separate output for
  each, which is a legitimate but useless transaction.

### Schedules that work (A4)

`amount`, `vesting_duration` and `recovery_grace` must be positive, so
`start_time < end_time < recovery_time` and the stream can be both withdrawn
by the beneficiary and recovered by the funder. The inline datum and the
absence of a stake credential and reference script keep the output spendable
by `linear_vesting`.

### Composability

The validator asserts only about its own inputs, the one stream output it
requires, the validity range and authorization. It never requires "exactly one
output at the vesting script", so a claim can share a transaction with other
vesting locks, vesting claims or other protocols (ContractsLibrary
`docs/ARCHITECTURE.md` §1.1). An output at the vesting address with a datum
that is not a `VestingDatum` is ignored, not a failure.

## What it deliberately does not enforce

### Reclaim constrains no outputs

After the deadline only the funder has a claim on an allocation, and the
funder authorizes the Reclaim. Constraining where the funds go would add cost
and protect no one. This also keeps Reclaim linear in the number of
allocations (up to 100 per transaction).

### Fund is not validated on-chain

Creating a UTxO runs no script. The off-chain builder
(`RewardAllocationContract.fund`) uses an inline datum, positive parameters, a
future deadline and exactly `amount` lovelace, and refuses script authorizers
whose reward account is not registered. Anyone else can still put anything at
the allocation address:

- **Fake allocations.** A UTxO with any `campaign_id` and `funder` can only
  lock its creator's own funds, but it can claim to be part of someone else's
  campaign. The frontend lists every allocation with a link to its funding
  transaction; a campaign must be identified by that transaction (or the
  funder's signature on it), never by `campaign_id` alone.
- **Over-funded allocations.** Lovelace above `amount` is not protected by
  the stream; the beneficiary can take it as change when claiming.
- **Under-funded allocations.** If the allocation holds less than `amount`,
  the beneficiary has to add the difference to claim, or the funder reclaims
  it after the deadline. The builder locks at least the min-ada of the future
  stream output.
- **Datum by hash.** Accepted: no rule depends on the allocation's datum
  being inline, so a datum hash does not lock funds for good (the preimage
  must be supplied at spend time). A UTxO without a datum is unspendable, as
  for any Plutus V3 script that expects one.

### Smuggled tokens

Neither the allocation nor the stream checks for extra native tokens.
ContractsLibrary vesting protects only the assets listed in its datum, so
tokens added to a stream are not schedule-protected. The protocol pays out
lovelace only.

## Trust assumptions

- **Script authorizers.** A script funder or beneficiary is satisfied by any
  withdrawal of its credential, of any amount, and one withdrawal satisfies
  every check for that credential in the transaction. That script must
  inspect the transaction it approves, which matters most for a script funder
  because Reclaim constrains no output. Its reward account must be registered
  and it must have a `withdraw` handler able to approve, or it can never
  authorize (a script funder could then neither Reclaim nor Recover).
- **Third-party validators sharing the stream output.** A5 excludes only the
  `linear_vesting` continuation case. Another validator that also accepts
  "some output at the vesting address with datum X and at least `amount`"
  without tagging it could be satisfied by the same output as a claim. Such a
  validator must not share a transaction with a claim whose promised stream
  equals its own requirement.
- **Funder exposure is bounded.** Funds locked by a claim are recoverable by
  the funder at the latest at `claim_deadline + vesting_duration +
  recovery_grace`, because `s <= claim_deadline`.
- **Lost credentials.** An unclaimed allocation returns to the funder after
  `claim_deadline`; a stream is recovered by the funder after its
  `recovery_time`.

## Operational notes

- **Chain tip lag.** On public networks the indexer's tip trails the wall
  clock, sometimes by a minute or more, and may be a few seconds ahead of the
  node that accepts submissions. A lower bound past the node's tip is refused
  (`OutsideValidityIntervalUTxO`). Off-chain code takes `now` from the latest
  block, never `Date.now()`, and on public networks subtracts a 30 s margin
  (`PUBLIC_NETWORK_LAG_MS`). This affects liveness, not safety: a refused
  transaction moves no funds.
- **API keys.** The Demeter key lives in gitignored `.env.local` files. The
  frontend never ships it to the browser: its dev and preview servers proxy
  `/blockfrost` to Demeter.
- **Test wallets.** The mnemonics used on preprod are throwaway test wallets
  in gitignored files. Never put a mainnet seed phrase in `.env.local`.

## Testing

`on-chain/validators/reward_allocation.test.ak` has 62 tests: at least one
must-reject case per rule (A1–A5, B1–B2) including the double-satisfaction
attacks above, accept cases for key and script authorizers and for
composed transactions, property tests over amounts, times and bounds, and a
CBOR vector shared with the off-chain tests so both sides encode the datums
identically. The devnet tests run every transaction against the real
validators on a Yaci DevKit chain, including a claim by the wrong key refused
by the node. `just test` runs all of them.

## Review status

- Internal security review of `reward_allocation` (2026-12-10): findings fixed
  and documented in the spec (stake-credential bypass of A2, continuation
  double satisfaction, hashed datums, script authorizers).
- External audit: **pending**. Required before mainnet.
