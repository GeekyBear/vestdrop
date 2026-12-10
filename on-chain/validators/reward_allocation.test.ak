//// Tests for `reward_allocation` against `spec/reward-allocation.md`.
//// Each rule (A1–A5, B1–B2) has a must-reject case (`fail` test) next to the
//// happy paths. Times are POSIX ms.

use aiken/builtin
use aiken/cbor
use aiken/fuzz
use aiken/interval
use cardano/address.{
  Address, Credential, Inline, Script, VerificationKey, from_script,
}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use reward_allocation.{AllocationDatum, Claim, Reclaim}

// --------------------------------------------------------------- fixtures --

const vesting_hash = #"22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1"

const own_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const funder_vkh = #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

const beneficiary_vkh =
  #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const dao_hash = #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

const stake_vkh = #"50505050505050505050505050505050505050505050505050505050"

const amount = 10_000_000

const duration = 100_000

const grace = 50_000

const deadline = 1_000_000

const lo = 800_000

const hi = 900_000

fn funder() -> Credential {
  VerificationKey(funder_vkh)
}

fn beneficiary() -> Credential {
  VerificationKey(beneficiary_vkh)
}

fn allocation() -> AllocationDatum {
  AllocationDatum {
    campaign_id: "campaign-1",
    funder: funder(),
    beneficiary: beneficiary(),
    amount,
    vesting_duration: duration,
    recovery_grace: grace,
    claim_deadline: deadline,
  }
}

fn ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
    output_index: index,
  }
}

fn own_ref() -> OutputReference {
  ref(0)
}

fn allocation_input_at(
  index: Int,
  address: Address,
  d: AllocationDatum,
) -> Input {
  Input {
    output_reference: ref(index),
    output: Output {
      address,
      value: from_lovelace(d.amount),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn allocation_input(index: Int, d: AllocationDatum) -> Input {
  allocation_input_at(index, from_script(own_hash), d)
}

fn stream_address() -> Address {
  from_script(vesting_hash)
}

/// The stream `d` promises, starting at `s`.
fn stream_datum(d: AllocationDatum, s: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: d.beneficiary,
    locker: d.funder,
    vesting: [VestedAsset { policy: "", name: "", total: d.amount }],
    start_time: s,
    end_time: s + d.vesting_duration,
    recovery_time: s + d.vesting_duration + d.recovery_grace,
  }
}

fn stream_output_with(datum: Data, lovelace: Int) -> Output {
  Output {
    address: stream_address(),
    value: from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn stream_output(d: AllocationDatum, s: Int) -> Output {
  stream_output_with(stream_datum(d, s), d.amount)
}

/// A valid claim of `d`: one allocation input, its stream starting at `hi`,
/// signed by a key beneficiary, valid in [lo, hi].
fn claim_tx(d: AllocationDatum, outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [allocation_input(0, d)],
    outputs,
    extra_signatories: [beneficiary_vkh],
    validity_range: interval.between(lo, hi),
  }
}

fn ok_claim_tx() -> Transaction {
  claim_tx(allocation(), [stream_output(allocation(), hi)])
}

/// Runs the handler as the ledger would: the datum argument is the spent
/// input's inline datum, or `None` if it has none or it does not decode.
fn run(redeemer, tx: Transaction) -> Bool {
  reward_allocation.reward_allocation.spend(
    vesting_hash,
    own_datum(tx),
    redeemer,
    own_ref(),
    tx,
  )
}

fn own_datum(tx: Transaction) -> Option<AllocationDatum> {
  when find_input(tx.inputs, own_ref()) is {
    Some(Input { output: Output { datum: InlineDatum(raw), .. }, .. }) ->
      if raw is d: AllocationDatum {
        Some(d)
      } else {
        None
      }
    _ -> None
  }
}

fn reclaim_tx(d: AllocationDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [allocation_input(0, d)],
    extra_signatories: [funder_vkh],
    validity_range: interval.after(deadline + 1),
  }
}

// ------------------------------------------------------------ claim: happy --

test claim_ok() {
  run(Claim, ok_claim_tx())
}

test claim_ok_at_deadline() {
  // hi == claim_deadline and s == claim_deadline are both allowed.
  let tx = Transaction {
    ..claim_tx(allocation(), [stream_output(allocation(), deadline)]),
    validity_range: interval.between(lo, deadline),
  }
  run(Claim, tx)
}

test claim_ok_start_later_than_hi() {
  // A5 allows any s in [hi, claim_deadline].
  run(Claim, claim_tx(allocation(), [stream_output(allocation(), hi + 1)]))
}

test claim_ok_overfunded_stream() {
  let d = allocation()
  run(Claim, claim_tx(d, [stream_output_with(stream_datum(d, hi), amount + 1)]))
}

test claim_ok_script_beneficiary_withdraw_zero() {
  let d = AllocationDatum { ..allocation(), beneficiary: Script(dao_hash) }
  let tx = Transaction {
    ..claim_tx(d, [stream_output(d, hi)]),
    extra_signatories: [],
    withdrawals: [Pair(Script(dao_hash), 0)],
  }
  run(Claim, tx)
}

// ------------------------------------------------------------- claim: A1 --

test claim_without_beneficiary_signature() fail {
  run(Claim, Transaction { ..ok_claim_tx(), extra_signatories: [] })
}

test claim_signed_by_funder_only() fail {
  run(Claim, Transaction { ..ok_claim_tx(), extra_signatories: [funder_vkh] })
}

test claim_script_beneficiary_without_withdrawal() fail {
  let d = AllocationDatum { ..allocation(), beneficiary: Script(dao_hash) }
  let tx = Transaction {
    ..claim_tx(d, [stream_output(d, hi)]),
    extra_signatories: [dao_hash],
  }
  run(Claim, tx)
}

// ------------------------------------------------------------- claim: A2 --

test claim_two_allocations_one_stream() fail {
  // Double satisfaction: two identical allocations, one stream output.
  let d = allocation()
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [allocation_input(0, d), allocation_input(1, d)],
  }
  run(Claim, tx)
}

test claim_two_allocations_two_streams() fail {
  // Batching is out of scope: forbidden even with one stream per allocation.
  let d = allocation()
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [allocation_input(0, d), allocation_input(1, d)],
    outputs: [stream_output(d, hi), stream_output(d, hi)],
  }
  run(Claim, tx)
}

test claim_second_allocation_under_other_stake_credential() fail {
  // Stake-credential bypass: the second allocation sits at the same script
  // but at a different full address. A2 counts by payment credential.
  let d = allocation()
  let staked = Address {
    payment_credential: Script(own_hash),
    stake_credential: Some(Inline(VerificationKey(stake_vkh))),
  }
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [allocation_input(0, d), allocation_input_at(1, staked, d)],
  }
  run(Claim, tx)
}

test claim_ok_own_input_under_stake_credential() {
  // The stake credential of the allocation itself does not matter.
  let d = allocation()
  let staked = Address {
    payment_credential: Script(own_hash),
    stake_credential: Some(Inline(VerificationKey(stake_vkh))),
  }
  run(
    Claim,
    Transaction { ..ok_claim_tx(), inputs: [allocation_input_at(0, staked, d)] },
  )
}

// ------------------------------------------------------------- claim: A3 --

test claim_infinite_upper_bound() fail {
  run(
    Claim,
    Transaction { ..ok_claim_tx(), validity_range: interval.after(lo) },
  )
}

test claim_after_deadline() fail {
  // hi past the deadline, even with lo before it.
  let tx = Transaction {
    ..claim_tx(allocation(), [stream_output(allocation(), deadline + 1)]),
    validity_range: interval.between(lo, deadline + 1),
  }
  run(Claim, tx)
}

// ------------------------------------------------------------- claim: A4 --

test claim_zero_amount() fail {
  let d = AllocationDatum { ..allocation(), amount: 0 }
  run(Claim, claim_tx(d, [stream_output(d, hi)]))
}

test claim_zero_vesting_duration() fail {
  let d = AllocationDatum { ..allocation(), vesting_duration: 0 }
  run(Claim, claim_tx(d, [stream_output(d, hi)]))
}

test claim_zero_recovery_grace() fail {
  let d = AllocationDatum { ..allocation(), recovery_grace: 0 }
  run(Claim, claim_tx(d, [stream_output(d, hi)]))
}

test claim_negative_vesting_duration() fail {
  let d = AllocationDatum { ..allocation(), vesting_duration: -1 }
  run(Claim, claim_tx(d, [stream_output(d, hi)]))
}

// ------------------------------------------------------------- claim: A5 --

test claim_without_stream_output() fail {
  run(Claim, claim_tx(allocation(), []))
}

test claim_start_backdated() fail {
  // s before hi: the stream would start vesting before the claim can land.
  run(Claim, claim_tx(allocation(), [stream_output(allocation(), hi - 1)]))
}

test claim_start_backdated_to_lower_bound() fail {
  // s == lo is inside the validity range but still before hi.
  run(Claim, claim_tx(allocation(), [stream_output(allocation(), lo)]))
}

test claim_start_after_deadline() fail {
  run(
    Claim,
    claim_tx(allocation(), [stream_output(allocation(), deadline + 1)]),
  )
}

test claim_stream_with_stake_credential() fail {
  let o = Output {
    ..stream_output(allocation(), hi),
    address: Address {
      payment_credential: Script(vesting_hash),
      stake_credential: Some(Inline(VerificationKey(stake_vkh))),
    },
  }
  run(Claim, claim_tx(allocation(), [o]))
}

test claim_stream_at_other_script() fail {
  let o = Output {
    ..stream_output(allocation(), hi),
    address: from_script(own_hash),
  }
  run(Claim, claim_tx(allocation(), [o]))
}

test claim_stream_with_datum_hash() fail {
  let o = Output {
    ..stream_output(allocation(), hi),
    datum: DatumHash(
      #"0000000000000000000000000000000000000000000000000000000000000000",
    ),
  }
  run(Claim, claim_tx(allocation(), [o]))
}

test claim_stream_without_datum() fail {
  let o = Output { ..stream_output(allocation(), hi), datum: NoDatum }
  run(Claim, claim_tx(allocation(), [o]))
}

test claim_stream_with_reference_script() fail {
  let o = Output {
    ..stream_output(allocation(), hi),
    reference_script: Some(own_hash),
  }
  run(Claim, claim_tx(allocation(), [o]))
}

test claim_stream_underfunded() fail {
  let d = allocation()
  run(Claim, claim_tx(d, [stream_output_with(stream_datum(d, hi), amount - 1)]))
}

test claim_stream_beneficiary_changed() fail {
  let d = allocation()
  let v = VestingDatum { ..stream_datum(d, hi), beneficiary: funder() }
  run(Claim, claim_tx(d, [stream_output_with(v, amount)]))
}

test claim_stream_locker_changed() fail {
  let d = allocation()
  let v = VestingDatum { ..stream_datum(d, hi), locker: beneficiary() }
  run(Claim, claim_tx(d, [stream_output_with(v, amount)]))
}

test claim_stream_total_below_amount() fail {
  let d = allocation()
  let v = VestingDatum {
    ..stream_datum(d, hi),
    vesting: [VestedAsset { policy: "", name: "", total: amount - 1 }],
  }
  run(Claim, claim_tx(d, [stream_output_with(v, amount)]))
}

test claim_stream_extra_vested_asset() fail {
  let d = allocation()
  let v = VestingDatum {
    ..stream_datum(d, hi),
    vesting: [
      VestedAsset { policy: "", name: "", total: amount },
      VestedAsset { policy: own_hash, name: "x", total: 0 },
    ],
  }
  let o = Output {
    ..stream_output_with(v, amount),
    value: from_lovelace(amount) |> add(own_hash, "x", 1),
  }
  run(Claim, claim_tx(d, [o]))
}

test claim_stream_duration_shortened() fail {
  let d = allocation()
  let v = VestingDatum { ..stream_datum(d, hi), end_time: hi + duration - 1 }
  run(Claim, claim_tx(d, [stream_output_with(v, amount)]))
}

test claim_stream_recovery_shortened() fail {
  let d = allocation()
  let v = VestingDatum {
    ..stream_datum(d, hi),
    recovery_time: hi + duration + grace - 1,
  }
  run(Claim, claim_tx(d, [stream_output_with(v, amount)]))
}

test claim_stream_datum_with_extra_field() fail {
  // Same fields plus a trailing one: must not match, since the datum is
  // compared as Data.
  let d = allocation()
  let v = stream_datum(d, hi)
  let raw: Data = builtin_constr(
    [
      as_data(v.beneficiary),
      as_data(v.locker),
      as_data(v.vesting),
      as_data(v.start_time),
      as_data(v.end_time),
      as_data(v.recovery_time),
      as_data(0),
    ],
  )
  run(Claim, claim_tx(d, [stream_output_with(raw, amount)]))
}

fn builtin_constr(fields: List<Data>) -> Data {
  builtin.constr_data(0, fields)
}

test claim_output_reused_as_vesting_continuation() fail {
  // Double satisfaction with linear_vesting: an existing, not yet started
  // stream with the very datum this allocation promises is spent in the same
  // tx, and its single continuation is also offered as the A5 stream. The
  // allocation's amount would leave unvested.
  let d = allocation()
  let existing = Input {
    output_reference: ref(7),
    output: stream_output(d, hi),
  }
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [allocation_input(0, d), existing],
    outputs: [stream_output(d, hi)],
  }
  run(Claim, tx)
}

test claim_second_identical_stream_next_to_spent_one() fail {
  // Same setup, plus a second output with the same datum. Conservative by
  // design: no output whose datum matches a spent stream counts for A5, even
  // if there are enough of them. Such a claim must wait or use another start.
  let d = allocation()
  let existing = Input {
    output_reference: ref(7),
    output: stream_output(d, hi),
  }
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [allocation_input(0, d), existing],
    outputs: [stream_output(d, hi), stream_output(d, hi)],
  }
  run(Claim, tx)
}

// ---------------------------------------------------- claim: composability --

test claim_ok_next_to_other_stream_output() {
  // Another vesting lock in the same tx, listed first, does not matter.
  let d = allocation()
  let other = stream_output_with(
    VestingDatum { ..stream_datum(d, hi), beneficiary: funder() },
    5_000_000,
  )
  run(Claim, claim_tx(d, [other, stream_output(d, hi)]))
}

test claim_ok_next_to_foreign_datum_at_vesting_address() {
  // An output at the vesting address whose datum is not a VestingDatum is
  // skipped, not a reason to fail.
  let d = allocation()
  let junk = stream_output_with(as_data(42), 2_000_000)
  run(Claim, claim_tx(d, [junk, stream_output(d, hi)]))
}

test claim_ok_alongside_vesting_claim() {
  // The same tx also spends an existing stream (as a vesting Claim would)
  // and recreates its continuation.
  let d = allocation()
  let existing = stream_datum(AllocationDatum { ..d, amount: 3_000_000 }, 0)
  let existing_input = Input {
    output_reference: ref(7),
    output: stream_output_with(existing, 3_000_000),
  }
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [allocation_input(0, d), existing_input],
    outputs: [stream_output_with(existing, 1_000_000), stream_output(d, hi)],
  }
  run(Claim, tx)
}

// --------------------------------------------------- datum (both actions) --

test claim_ok_input_with_datum_hash() {
  // A datum hash is accepted: the ledger supplies the preimage as `datum`.
  let input = allocation_input(0, allocation())
  let tx = Transaction {
    ..ok_claim_tx(),
    inputs: [
      Input {
        ..input,
        output: Output {
          ..input.output,
          datum: DatumHash(
            #"0000000000000000000000000000000000000000000000000000000000000000",
          ),
        },
      },
    ],
  }
  reward_allocation.reward_allocation.spend(
    vesting_hash,
    Some(allocation()),
    Claim,
    own_ref(),
    tx,
  )
}

test spend_without_datum() fail {
  // An input without a datum cannot be spent (`datum` is `None`). A datum
  // that does not decode to `AllocationDatum` fails earlier, when the handler
  // decodes its argument, which a direct call in a test does not exercise.
  let input = allocation_input(0, allocation())
  let tx = Transaction {
    ..reclaim_tx(allocation()),
    inputs: [
      Input { ..input, output: Output { ..input.output, datum: NoDatum } },
    ],
  }
  run(Reclaim, tx)
}

test reclaim_ok_input_with_datum_hash() {
  // An allocation locked with a datum hash can still be reclaimed.
  let input = allocation_input(0, allocation())
  let tx = Transaction {
    ..reclaim_tx(allocation()),
    inputs: [
      Input {
        ..input,
        output: Output {
          ..input.output,
          datum: DatumHash(
            #"0000000000000000000000000000000000000000000000000000000000000000",
          ),
        },
      },
    ],
  }
  reward_allocation.reward_allocation.spend(
    vesting_hash,
    Some(allocation()),
    Reclaim,
    own_ref(),
    tx,
  )
}

// ---------------------------------------------------------- reclaim: happy --

test reclaim_ok() {
  run(Reclaim, reclaim_tx(allocation()))
}

test reclaim_ok_bounded_range() {
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      validity_range: interval.between(deadline + 1, deadline + 10),
    },
  )
}

test reclaim_ok_script_funder_withdraw_zero() {
  let d = AllocationDatum { ..allocation(), funder: Script(dao_hash) }
  let tx = Transaction {
    ..reclaim_tx(d),
    extra_signatories: [],
    withdrawals: [Pair(Script(dao_hash), 0)],
  }
  run(Reclaim, tx)
}

test reclaim_ok_several_allocations() {
  let d = allocation()
  let tx = Transaction {
    ..reclaim_tx(d),
    inputs: [allocation_input(0, d), allocation_input(1, d)],
  }
  run(Reclaim, tx)
}

// ------------------------------------------------------------ reclaim: B1 --

test reclaim_without_funder_signature() fail {
  run(
    Reclaim,
    Transaction { ..reclaim_tx(allocation()), extra_signatories: [] },
  )
}

test reclaim_by_beneficiary() fail {
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      extra_signatories: [beneficiary_vkh],
    },
  )
}

test reclaim_script_funder_without_withdrawal() fail {
  let d = AllocationDatum { ..allocation(), funder: Script(dao_hash) }
  run(Reclaim, Transaction { ..reclaim_tx(d), extra_signatories: [dao_hash] })
}

// ------------------------------------------------------------ reclaim: B2 --

test reclaim_at_deadline() fail {
  // lower bound == claim_deadline: a claim could still be valid then.
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      validity_range: interval.after(deadline),
    },
  )
}

test reclaim_before_deadline() fail {
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      validity_range: interval.between(lo, hi),
    },
  )
}

test reclaim_infinite_lower_bound() fail {
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      validity_range: interval.before(deadline + 10),
    },
  )
}

test claim_with_range_entirely_after_deadline() fail {
  // Invariant 6: the same expired allocation cannot be claimed either.
  let tx = Transaction {
    ..claim_tx(allocation(), [stream_output(allocation(), deadline + 1)]),
    validity_range: interval.between(deadline + 1, deadline + 1),
  }
  run(Claim, tx)
}

// ------------------------------------------------------- shared vectors --
// The same datums and CBOR are asserted off-chain in
// off-chain/src/allocation.test.ts (VECTOR_ALLOCATION_CBOR, VECTOR_STREAM_CBOR):
// a change in either encoding breaks both sides.

fn vector_allocation() -> AllocationDatum {
  AllocationDatum { ..allocation(), beneficiary: Script(dao_hash) }
}

test vector_allocation_datum_cbor() {
  cbor.serialise(vector_allocation()) == #"d8799f4a63616d706169676e2d31d8799f581cf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0ffd87a9f581cd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0ff1a009896801a000186a019c3501a000f4240ff"
}

test vector_stream_datum_cbor() {
  cbor.serialise(stream_datum(vector_allocation(), hi)) == #"d8799fd87a9f581cd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0ffd8799f581cf0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0ff9fd8799f40401a00989680ffff1a000dbba01a000f42401a00100590ff"
}

// ------------------------------------------------------------ properties --
// A5 start window and B2 lower bound, over the whole range rather than at the
// edges only. `fail` on a property means it must fail for every sample.

fn starts_in_window() -> Fuzzer<Int> {
  fuzz.int_between(hi, deadline)
}

fn backdated_times() -> Fuzzer<Int> {
  fuzz.int_between(0, hi - 1)
}

fn times_after_deadline() -> Fuzzer<Int> {
  fuzz.int_between(deadline + 1, deadline + 10_000_000)
}

fn times_until_deadline() -> Fuzzer<Int> {
  fuzz.int_between(0, deadline)
}

test prop_claim_ok_for_any_start_in_window(s via starts_in_window()) {
  run(Claim, claim_tx(allocation(), [stream_output(allocation(), s)]))
}

test prop_claim_backdated_start(s via backdated_times()) fail {
  run(Claim, claim_tx(allocation(), [stream_output(allocation(), s)]))
}

test prop_claim_start_after_deadline(s via times_after_deadline()) fail {
  run(Claim, claim_tx(allocation(), [stream_output(allocation(), s)]))
}

test prop_claim_any_upper_bound_after_deadline(
  h via times_after_deadline(),
) fail {
  let tx = Transaction {
    ..claim_tx(allocation(), [stream_output(allocation(), h)]),
    validity_range: interval.between(lo, h),
  }
  run(Claim, tx)
}

test prop_reclaim_ok_after_deadline(l via times_after_deadline()) {
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      validity_range: interval.after(l),
    },
  )
}

test prop_reclaim_not_until_deadline(l via times_until_deadline()) fail {
  run(
    Reclaim,
    Transaction {
      ..reclaim_tx(allocation()),
      validity_range: interval.after(l),
    },
  )
}
