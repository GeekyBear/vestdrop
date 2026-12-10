//// Vested reward campaigns: allocation validator.
////
//// A funder locks one allocation UTxO per beneficiary at this script. A
//// `Claim` does not pay out: it turns the allocation into a ContractsLibrary
//// linear vesting stream for the beneficiary, with the funder as locker. An
//// allocation left unclaimed after `claim_deadline` goes back to the funder
//// (`Reclaim`).
////
//// Specification: `spec/reward-allocation.md` (rules A1–A5, B1–B2).
//// Times are POSIX milliseconds.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

pub type AllocationDatum {
  /// Groups the allocations of one campaign. Not checked on-chain.
  campaign_id: ByteArray,
  /// Reclaims after the deadline; becomes the `locker` of the stream.
  funder: Credential,
  /// Claims; becomes the `beneficiary` of the stream.
  beneficiary: Credential,
  /// Reward in lovelace.
  amount: Int,
  /// `end_time - start_time` of the stream, in ms.
  vesting_duration: Int,
  /// `recovery_time - end_time` of the stream, in ms.
  recovery_grace: Int,
  /// Claims must be included before it (exclusive upper bound), in ms.
  claim_deadline: Int,
}

pub type AllocationRedeemer {
  /// The beneficiary turns the allocation into a vesting stream.
  Claim
  /// The funder recovers an expired allocation.
  Reclaim
}

validator reward_allocation(vesting_script: ScriptHash) {
  spend(
    datum: Option<AllocationDatum>,
    redeemer: AllocationRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    // The spent input must carry a datum, inline or by hash (the ledger then
    // requires its preimage), that decodes to `AllocationDatum`; the handler
    // decodes it at the validator boundary. Nothing here depends on the datum
    // being inline, so a hash never locks the allocation for good.
    expect Some(d) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        claim(d, vesting_script, own_input.output.address, self)
      }
      // No lookup of the own input: reclaiming N allocations stays linear.
      Reclaim -> reclaim(d, self)
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------------------------------------------ claim --

fn claim(
  d: AllocationDatum,
  vesting_script: ScriptHash,
  own_address: Address,
  self: Transaction,
) -> Bool {
  // A1: the beneficiary authorizes (signature or withdraw-0).
  expect is_authorized(d.beneficiary, self.extra_signatories, self.withdrawals)

  // A2: exactly one input under this script's payment credential. Counting by
  // payment credential (not full address) closes the stake-credential bypass
  // of double satisfaction.
  let own = own_address.payment_credential
  expect
    list.count(
      self.inputs,
      fn(i: Input) { i.output.address.payment_credential == own },
    ) == 1

  // A3: finite upper bound, not after the deadline. "Not passed yet" is
  // checked against the upper bound.
  expect Finite(hi) = self.validity_range.upper_bound.bound_type
  expect hi <= d.claim_deadline

  // A4: a schedule the vesting contract can claim and cancel.
  expect d.amount > 0
  expect d.vesting_duration > 0
  expect d.recovery_grace > 0

  // A5: some output is exactly the promised stream and is not the
  // continuation of a stream spent in this transaction. Other outputs,
  // including other vesting streams, are ignored (composability).
  let stream_address = Address {
    payment_credential: Script(vesting_script),
    stake_credential: None,
  }
  list.any(
    self.outputs,
    fn(o: Output) {
      and {
        o.address == stream_address,
        o.reference_script == None,
        lovelace_of(o.value) >= d.amount,
        is_promised_stream(o, d, hi),
        !continues_spent_stream(o, self.inputs),
      }
    },
  )
}

/// Some input spends a stream with the output's address and datum. Such an
/// output may be (or be counted as) that stream's `linear_vesting`
/// continuation, so it cannot also be the allocation's stream: otherwise one
/// output would satisfy both validators and the allocation's `amount` would
/// leave unvested (double satisfaction).
fn continues_spent_stream(o: Output, inputs: List<Input>) -> Bool {
  list.any(
    inputs,
    fn(i: Input) { i.output.address == o.address && i.output.datum == o.datum },
  )
}

/// The output's inline datum equals, as Data, the stream promised by `d` for
/// some start `s` with `hi <= s <= claim_deadline`. `s` is read from the
/// output's own datum; the full datum is then rebuilt and compared as Data, so
/// no field can be added, dropped or reordered. A datum that is not a
/// `VestingDatum` makes this output not match, without failing the
/// transaction (another protocol may own outputs at the same address).
fn is_promised_stream(o: Output, d: AllocationDatum, hi: Int) -> Bool {
  when o.datum is {
    InlineDatum(v) ->
      if v is candidate: VestingDatum {
        let s = candidate.start_time
        let end_time = s + d.vesting_duration
        let expected: Data = VestingDatum {
          beneficiary: d.beneficiary,
          locker: d.funder,
          vesting: [VestedAsset { policy: "", name: "", total: d.amount }],
          start_time: s,
          end_time,
          recovery_time: end_time + d.recovery_grace,
        }
        and {
          hi <= s,
          s <= d.claim_deadline,
          v == expected,
        }
      } else {
        False
      }
    _ -> False
  }
}

// ---------------------------------------------------------------- reclaim --

fn reclaim(d: AllocationDatum, self: Transaction) -> Bool {
  // B1: the funder authorizes.
  expect is_authorized(d.funder, self.extra_signatories, self.withdrawals)
  // B2: the whole validity range is after the deadline. "Has passed" is
  // checked against the lower bound.
  expect Finite(lo) = self.validity_range.lower_bound.bound_type
  lo > d.claim_deadline
}
