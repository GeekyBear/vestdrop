# Vested reward campaigns

> Status: Draft. On-chain: `on-chain/validators/reward_allocation.ak`
> (tests in `reward_allocation.test.ak`) and
> `on-chain/validators/linear_vesting.ak` (ContractsLibrary reference
> validator, verbatim). Times are POSIX **milliseconds** throughout.

## Overview

A **funder** (a protocol, a DAO, a team) runs a reward campaign by locking one
**allocation** UTxO per **beneficiary** at the `reward_allocation` script.
Claiming an allocation does not pay out immediately. It converts the
allocation into a **linear vesting stream** of
[ContractsLibrary](https://github.com/input-output-hk/contracts-library)
(`docs/vesting/spec.md` there), which then releases the reward to the
beneficiary between `start_time` and `end_time`. An allocation that is not
claimed by the campaign's `claim_deadline` goes back to the funder.

One UTxO per allocation keeps claims independent: beneficiaries never contend
for the same input, so no batching is needed. The cost is funding: `N`
allocations need `N` outputs, each with its own min-ada. A version that scales
to large campaigns would keep eligibility in a Merkle structure (e.g. Merkle
Patricia Forestry) and create allocations lazily. That is out of scope here.

## Actors

| Actor       | Role |
|-------------|------|
| Funder      | Creates the allocations (Fund). Reclaims allocations left unclaimed after `claim_deadline` (Reclaim). Becomes the `locker` of every vesting stream created from its allocations, so it can recover what the beneficiary leaves unclaimed after the stream's `recovery_time`. |
| Beneficiary | Claims its allocation before `claim_deadline`, turning it into a vesting stream (Claim). Withdraws vested funds from the stream (vesting `Claim`). |

Both are a `Credential`. A `VerificationKey(vkh)` credential authorizes by
signing the transaction (`vkh` in `extra_signatories`). A `Script(hash)`
credential authorizes by being invoked through a withdrawal in the same
transaction (withdraw-0 pattern). This is
`contracts_library/authorization.is_authorized`, the same rule the vesting
contract uses, so a multisig, DAO or smart wallet can fill either role.

## Assets

- **Reward**: lovelace. Each allocation is for `amount` lovelace.
- No tokens are minted. Allocations are identified by their UTxO, campaigns by
  `campaign_id` (off-chain only, see below).

Native-token rewards are out of scope. Supporting them means replacing
`amount: Int` with a list of `(policy, name, quantity)` and building the
vesting bundle from it.

## Validators

### `reward_allocation` (spending validator)

Parameter:
- `vesting_script: ScriptHash`: the hash of the linear vesting validator,
  `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`, which
  `linear_vesting` in `blueprint/plutus.json` must also have.

Datum (inline, or by hash with the preimage in the witness set):

```aiken
pub type AllocationDatum {
  campaign_id: ByteArray,    // groups allocations of one campaign; not checked on-chain
  funder: Credential,        // reclaims after the deadline; locker of the stream
  beneficiary: Credential,   // claims; beneficiary of the stream
  amount: Int,               // reward in lovelace
  vesting_duration: Int,     // ms, end_time - start_time of the stream
  recovery_grace: Int,       // ms, recovery_time - end_time of the stream
  claim_deadline: Int,       // ms, claims must be included before it
}
```

Redeemer:

```aiken
pub type AllocationRedeemer {
  Claim    // Constr 0: the beneficiary turns the allocation into a stream
  Reclaim  // Constr 1: the funder recovers an expired allocation
}
```

A spend whose input has no datum, or a datum that does not decode to
`AllocationDatum`, fails (both redeemers). Inline and hashed datums are both
accepted: no rule depends on the allocation's datum being inline (the stream's
must be, A5), so a datum hash never locks an allocation for good.

#### `Claim` rules

Let `own` be the payment credential of the spent input's address (this
script), and `hi` the upper bound of the validity range.

- **A1 (authorization).** `beneficiary` is authorized.
- **A2 (one allocation per transaction).** Exactly one transaction input has
  payment credential `own`. The count is by payment credential, not by full
  address, so allocations held at the same script under different stake
  credentials are counted together.
- **A3 (deadline).** `hi` is finite and `hi <= claim_deadline`. The
  ledger's upper bound is exclusive, so a claim is included strictly before
  `claim_deadline`. With B2 (`lo > claim_deadline`, inclusive lower bound),
  inclusion at exactly `claim_deadline` is neither a claim nor a reclaim: if
  the deadline falls on a slot start, that whole slot is idle. The bound
  inclusivity flags are not read; the checks hold for either.
- **A4 (schedule sanity).** `amount > 0`, `vesting_duration > 0`,
  `recovery_grace > 0`.
- **A5 (stream output).** Some transaction output `o` satisfies all of:
  - `o.address == Address { payment_credential: Script(vesting_script), stake_credential: None }`;
  - `o.datum == InlineDatum(v)` where `v` is **equal as Data** to the
    encoding of
    `VestingDatum { beneficiary, locker: funder, vesting: [VestedAsset { policy: "", name: "", total: amount }], start_time: s, end_time: s + vesting_duration, recovery_time: s + vesting_duration + recovery_grace }`
    for some integer `s`, with `beneficiary`, `funder`, `amount`,
    `vesting_duration` and `recovery_grace` taken from the allocation datum;
  - `hi <= s <= claim_deadline`;
  - `lovelace_of(o.value) >= amount`;
  - `o.reference_script == None`;
  - no transaction input has both `o.address` and `o.datum` (the output is
    not, and cannot be counted as, the `linear_vesting` continuation of a
    stream spent in the same transaction).

Nothing else is constrained: no total input/output counts, no other outputs,
no fees, no change.

#### `Reclaim` rules

- **B1 (authorization).** `funder` is authorized.
- **B2 (expiry).** The validity range is entirely after `claim_deadline`: its
  lower bound is finite and `> claim_deadline`.

Several allocations may be reclaimed in one transaction. No output is
constrained, because the funder authorizes the transaction and is the only
party with a claim on an expired allocation.

### `linear_vesting` (spending validator, ContractsLibrary)

Used unchanged; see ContractsLibrary `docs/vesting/spec.md`. Summary:
`VestingDatum { beneficiary: Credential, locker: Credential, vesting: List<VestedAsset { policy, name, total }>, start_time, end_time, recovery_time }`,
redeemers `Claim` (beneficiary withdraws the vested part, the rest stays in a
continuation with the same address and datum) and `Cancel` (locker recovers
everything after `recovery_time`). Creating a stream runs no script, which is
why `reward_allocation` enforces A5.

## Transactions

### Fund

| | |
|---|---|
| Inputs  | Funder's wallet UTxOs. |
| Outputs | One output per beneficiary at the `reward_allocation` address with an inline `AllocationDatum` and at least `amount` lovelace (and at least min-ada). |
| Scripts | None run. |

Fund is not validated on-chain. The off-chain builder must:
- use an inline datum (a datum hash is accepted on-chain, but then every
  spend must supply the preimage; no datum makes the UTxO unspendable);
- set `amount > 0`, `vesting_duration > 0`, `recovery_grace > 0`, and
  `claim_deadline` in the future;
- lock exactly `amount` lovelace, with `amount` at least the min-ada of the
  future vesting output.

### Claim

| | |
|---|---|
| Inputs  | The allocation UTxO (redeemer `Claim`); beneficiary's UTxOs for fees and collateral. |
| Outputs | The stream output of A5, holding `amount` lovelace. Change to the beneficiary. |
| Validity | Upper bound `hi <= claim_deadline`. The builder sets `s = hi`, so the stream starts at the moment the claim stops being valid. |
| Signers / withdrawals | The beneficiary's key, or a withdraw-0 of its script. |

Off-chain the upper bound is a slot. `hi` is that slot's POSIX time, so `s`
must be computed from the slot (after rounding), not from the requested
wall-clock time.

### Reclaim

| | |
|---|---|
| Inputs  | One or more expired allocation UTxOs (redeemer `Reclaim`). |
| Outputs | Unconstrained (to the funder). |
| Validity | Lower bound `> claim_deadline`. |
| Signers / withdrawals | The funder's key, or a withdraw-0 of its script. |

### Batch size

Fund and Reclaim take many allocations per transaction; Claim takes one (A2).
Measured on a Yaci devnet (`off-chain/src/allocation.integration.test.ts`):

| Transaction | Cost per allocation | Binding limit | Documented maximum |
|---|---|---|---|
| Fund | ~147 bytes (output + inline datum) | 16 384-byte transaction size: ~110 fit | 100 |
| Reclaim | ~54 bytes, ~45 k memory, ~15 M steps | transaction size (~250); memory would allow ~300 | 100 (one Fund's worth) |

The maximum of 100 leaves room for the funder's fee inputs. A larger campaign
is funded in several transactions; the builder refuses a transaction over the
size limit before anything is signed.

### Vesting Claim and Cancel

Built with `claimParts` / `cancelParts` from `@contracts-library/meshjs`
against the stream UTxO, exactly as in ContractsLibrary.

## Invariants

1. **Only the beneficiary claims.** An allocation becomes a stream only with
   the beneficiary's authorization (A1).
2. **The reward is vested, never paid at once.** A claim must create a stream
   holding at least `amount` lovelace whose schedule protects exactly
   `amount`, starting no earlier than the latest possible inclusion time
   (`s >= hi`), so the beneficiary cannot backdate it (A5).
3. **The stream is exactly the one the funder promised.** Beneficiary,
   locker, asset, total, duration and grace are fixed by the allocation; the
   datum is compared as Data, so no field can be added, dropped or reordered
   (A5).
4. **The stream is spendable.** `start_time < end_time < recovery_time`
   (A4), the datum is inline, the bundle has a single ada entry, and the
   output carries no reference script and no stake credential, so vesting
   `Claim` and `Cancel` both work on it.
5. **No double satisfaction.** A claim spends one allocation, so one stream
   output cannot be counted for two allocations (A2). Two allocations at
   different stake addresses of this script do not escape the rule, because
   it counts by payment credential. Nor can the stream output double as the
   continuation of a vesting stream spent in the same transaction (last
   clause of A5): otherwise a beneficiary holding a not-yet-started stream
   with the same datum (same funder, amount, duration, grace and start) could
   spend it next to the allocation, recreate it once, and take the
   allocation's `amount` at once. The clause is conservative: it also rejects
   a claim whose stream is identical to a spent one even when a separate
   output is provided for each.
6. **Claims stop at the deadline, reclaims start after it.** A claim needs
   `hi <= claim_deadline` (A3); a reclaim needs `lower bound > claim_deadline`
   (B2). No transaction can do both on the same allocation.
7. **The funder's exposure is bounded.** Funds locked by a claim are
   recoverable by the funder at the latest at
   `claim_deadline + vesting_duration + recovery_grace` (because
   `s <= claim_deadline`).
8. **Composability.** `reward_allocation` asserts only about its own inputs,
   the stream output it requires, the validity range and authorization. It
   never requires "exactly one output at the vesting script", so a claim can
   share a transaction with other vesting locks, vesting claims, or other
   protocols.

## Threat model and assumptions

- **Fake allocations.** Anyone can create a UTxO at the `reward_allocation`
  address with any datum. It can only lock the creator's own funds. Frontends
  must treat `campaign_id` and `funder` as claims made by whoever created the
  UTxO: list a campaign by the funding transaction (or by the funder's
  signature on it), not by `campaign_id` alone.
- **Over-funded allocations.** Lovelace above `amount` is not protected by the
  stream. At claim time the beneficiary can take it as change. The Fund
  builder must lock exactly `amount`.
- **Under-funded allocations.** If the allocation holds less than `amount`,
  the beneficiary must add the difference to claim. Otherwise the funder
  reclaims it after the deadline.
- **Lost beneficiary credential.** The allocation is reclaimed after
  `claim_deadline`. A stream is recovered by the funder after its
  `recovery_time`.
- **Script authorizers.** A script credential is satisfied by the presence
  of a withdrawal for it (see `contracts_library/authorization`), of any
  amount; one withdrawal satisfies every check for that credential in the
  transaction. That script must check the transaction it approves, which
  matters most for a script funder, since Reclaim constrains no output. Its
  reward account must be registered and the script must have a `withdraw`
  handler that can approve: otherwise it can never authorize, and a script
  funder can neither Reclaim nor Cancel the stream. The Fund builder
  (`RewardAllocationContract.fund`) refuses script authorizers whose reward
  account the provider does not report as registered; it cannot check the
  handler.
- **Other validators requiring a vesting output.** A5 excludes only the
  `linear_vesting` continuation case. A third-party validator that also
  accepts "some output at the vesting address with datum X and at least
  `amount`", without tagging it, could be satisfied by the same output as a
  claim. Such a validator must not share a transaction with a claim whose
  promised stream equals its own requirement.
- **Time.** On-chain time is read from the validity range only. The ledger
  guarantees inclusion happens within it.

## Out of scope

- Batching several claims in one transaction (forbidden by A2).
- Native-token rewards.
- Merkle-based eligibility.
- A cliff in the vesting schedule (the ContractsLibrary schedule is purely
  linear).

## Implementation

- Validators: `on-chain/validators/reward_allocation.ak`,
  `on-chain/validators/linear_vesting.ak`.
- Library: `input-output-hk/contracts-library-aiken` v0.2.0
  (`contracts_library/vesting/types`, `contracts_library/authorization`).
- Transactions: `off-chain/` (MeshJS, `@contracts-library/meshjs` 0.2.0).
- Frontend: `frontend/` (lists allocations with their funding transaction, per
  the threat model above).
- Compiled validators: `blueprint/plutus.json`.
