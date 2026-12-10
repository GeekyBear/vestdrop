//// Vested reward campaigns: allocation validator.
////
//// A funder locks one allocation UTxO per beneficiary at this script. The
//// reward is a bundle of assets (ada and/or native tokens). A `Claim` does not
//// pay out: it turns the allocation into a ContractsLibrary linear vesting
//// stream of that bundle for the beneficiary, with the funder as locker, and
//// pays the protocol fee (`fee_bps` of each reward asset) to `fee_address`.
//// An allocation left unclaimed after `claim_deadline` goes back to the
//// funder, without a fee (`Reclaim`).
////
//// Specification: `spec/reward-allocation.md` (rules A1–A6, B1–B2).
//// Times are POSIX milliseconds.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{quantity_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/vesting/linear.{bundle_well_formed}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

pub type AllocationDatum {
  /// Groups the allocations of one campaign. Not checked on-chain.
  campaign_id: ByteArray,
  /// Reclaims after the deadline; becomes the `locker` of the stream.
  funder: Credential,
  /// Claims; becomes the `beneficiary` of the stream.
  beneficiary: Credential,
  /// Reward bundle, vested together: strictly ascending by `(policy, name)`
  /// (ada is `("", "")`), every `total > 0`. Becomes the stream's `vesting`.
  reward: List<VestedAsset>,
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

validator reward_allocation(
  vesting_script: ScriptHash,
  fee_address: Address,
  fee_bps: Int,
) {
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
        claim(
          d,
          vesting_script,
          fee_address,
          fee_bps,
          own_ref,
          own_input.output.address,
          self,
        )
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
  fee_address: Address,
  fee_bps: Int,
  own_ref: OutputReference,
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

  // A4: a bundle and a schedule the vesting contract can claim and cancel.
  // `bundle_well_formed` is the vesting contract's own check (strictly
  // ascending keys, totals >= 0); empty bundles and zero totals are refused
  // on top of it.
  expect d.reward != []
  expect bundle_well_formed(d.reward)
  expect list.all(d.reward, fn(a) { a.total > 0 })
  expect d.vesting_duration > 0
  expect d.recovery_grace > 0

  // A5: some output is exactly the promised stream and is not the
  // continuation of a stream spent in this transaction. Other outputs,
  // including other vesting streams, are ignored (composability).
  let stream_address = Address {
    payment_credential: Script(vesting_script),
    stake_credential: None,
  }
  expect
    list.any(
      self.outputs,
      fn(o: Output) {
        and {
          o.address == stream_address,
          o.reference_script == None,
          holds_reward(o, d.reward),
          is_promised_stream(o, d, hi),
          !continues_spent_stream(o, self.inputs),
        }
      },
    )

  // A6: the protocol fee, tagged with this allocation's output reference so
  // that the fee output cannot also count for another validator's payment.
  fee_paid(d.reward, fee_address, fee_bps, own_ref, self.outputs)
}

/// The output holds at least `total` of every asset of the bundle.
fn holds_reward(o: Output, reward: List<VestedAsset>) -> Bool {
  list.all(reward, fn(a) { quantity_of(o.value, a.policy, a.name) >= a.total })
}

/// Fee owed on one reward asset: `fee_bps` basis points of its total, floored.
pub fn fee_of(total: Int, fee_bps: Int) -> Int {
  total * fee_bps / 10_000
}

/// Every positive fee is paid by one output at `fee_address` whose inline
/// datum is `own_ref`. When every fee rounds to zero, no fee output is needed.
fn fee_paid(
  reward: List<VestedAsset>,
  fee_address: Address,
  fee_bps: Int,
  own_ref: OutputReference,
  outputs: List<Output>,
) -> Bool {
  let fees = list.filter_map(
    reward,
    fn(a) {
      let fee = fee_of(a.total, fee_bps)
      if fee > 0 {
        Some(VestedAsset { ..a, total: fee })
      } else {
        None
      }
    },
  )
  when fees is {
    [] -> True
    _ -> {
      let tag = InlineDatum(own_ref)
      list.any(
        outputs,
        fn(o: Output) {
          and {
            o.address == fee_address,
            o.datum == tag,
            holds_reward(o, fees),
          }
        },
      )
    }
  }
}

/// Some input spends a stream with the output's address and datum. Such an
/// output may be (or be counted as) that stream's `linear_vesting`
/// continuation, so it cannot also be the allocation's stream: otherwise one
/// output would satisfy both validators and the allocation's reward would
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
          vesting: d.reward,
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
