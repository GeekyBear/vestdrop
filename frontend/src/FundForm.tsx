import { useEffect, useMemo, useState } from "react";
import { type AllocationDatum, feeOf, keyCredentialOf } from "vestdrop-off-chain";

import { errorMessage, NETWORK_ID, type Session, walletBalance } from "./chain";
import {
  assetOfUnit,
  formatAda,
  formatQuantity,
  formatValue,
  fundSummary,
  isEmpty,
  parseAda,
  parseBeneficiaries,
  parseTokenQuantity,
  shortfall,
  tokenName,
  tokensOf,
  utf8ToHex,
  type Value,
  valueFrom,
} from "./model";

const UNIT_MS = { min: 60_000, h: 3_600_000, d: 86_400_000 } as const;
type Unit = keyof typeof UNIT_MS;

/** `datetime-local` wants local time without zone. */
const toLocalInput = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};

function DurationInput(props: {
  value: string;
  unit: Unit;
  onValue: (v: string) => void;
  onUnit: (u: Unit) => void;
}) {
  return (
    <div className="duration">
      <input
        type="number"
        min="1"
        step="1"
        value={props.value}
        onChange={(e) => props.onValue(e.target.value)}
      />
      <select value={props.unit} onChange={(e) => props.onUnit(e.target.value as Unit)}>
        <option value="min">minutes</option>
        <option value="h">hours</option>
        <option value="d">days</option>
      </select>
    </div>
  );
}

export function FundForm(props: {
  session: Session;
  busy: boolean;
  /** Another transaction is being signed or waits for a block. */
  blocked: boolean;
  onFund: (allocations: AllocationDatum[], label: string) => void;
}) {
  const [campaign, setCampaign] = useState("");
  /** `lovelace` or a token's unit. */
  const [unit, setUnit] = useState("lovelace");
  const [balance, setBalance] = useState<Value | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [list, setList] = useState("");
  const [deadline, setDeadline] = useState(toLocalInput(Date.now() + UNIT_MS.d));
  const [vesting, setVesting] = useState("7");
  const [vestingUnit, setVestingUnit] = useState<Unit>("d");
  const [grace, setGrace] = useState("30");
  const [graceUnit, setGraceUnit] = useState<Unit>("d");

  // Read the balance again once a transaction is settled (blocked → false).
  useEffect(() => {
    if (props.blocked) return;
    let live = true;
    walletBalance(props.session).then(
      (assets) => live && (setBalance(valueFrom(assets)), setBalanceError(null)),
      (e) => live && setBalanceError(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [props.session, props.blocked]);

  const tokens = useMemo(() => (balance ? tokensOf(balance) : []), [balance]);
  const ada = unit === "lovelace";
  // A token picked earlier and since spent stays selectable until switched.
  const asset = assetOfUnit(unit);

  const parsed = useMemo((): { error: string } | { allocations: AllocationDatum[] } => {
    try {
      if (!campaign.trim()) return { error: "Name the campaign." };
      const rows = parseBeneficiaries(list, ada ? parseAda : parseTokenQuantity);
      if (rows.length === 0) return { error: "Add at least one beneficiary." };
      const claimDeadline = new Date(deadline).getTime();
      if (!Number.isFinite(claimDeadline)) return { error: "Pick a claim deadline." };
      if (claimDeadline <= Date.now() + 5 * 60_000) {
        return { error: "The claim deadline must be at least 5 minutes away." };
      }
      const vestingDuration = Number(vesting) * UNIT_MS[vestingUnit];
      const recoveryGrace = Number(grace) * UNIT_MS[graceUnit];
      if (!Number.isSafeInteger(vestingDuration) || vestingDuration <= 0) {
        return { error: "The vesting duration must be a positive whole number." };
      }
      if (!Number.isSafeInteger(recoveryGrace) || recoveryGrace <= 0) {
        return { error: "The recovery grace must be a positive whole number." };
      }
      const funder = props.session.credential;
      const testnet = NETWORK_ID === 0;
      const seen = new Set<string>();
      const allocations = rows.map(({ address, amount }, i) => {
        if (address.startsWith("addr_test") !== testnet || !address.startsWith("addr")) {
          throw new Error(`Line ${i + 1}: not a ${testnet ? "testnet" : "mainnet"} address`);
        }
        let beneficiary;
        try {
          beneficiary = keyCredentialOf(address);
        } catch {
          throw new Error(`Line ${i + 1}: needs an address with a key payment credential`);
        }
        if (seen.has(beneficiary.hash)) throw new Error(`Line ${i + 1}: duplicate beneficiary`);
        seen.add(beneficiary.hash);
        if (amount <= 0n) throw new Error(`Line ${i + 1}: the reward must be positive`);
        return {
          campaignId: utf8ToHex(campaign.trim()),
          funder,
          beneficiary,
          reward: [{ ...asset, total: amount }],
          vestingDuration,
          recoveryGrace,
          claimDeadline,
        };
      });
      if (utf8ToHex(campaign.trim()).length > 128) return { error: "Campaign name: 64 bytes at most." };
      return { allocations };
    } catch (e) {
      return { error: (e as Error).message };
    }
    // `asset` is derived from `unit`.
  }, [campaign, list, unit, deadline, vesting, vestingUnit, grace, graceUnit, props.session.credential]);

  const contract = props.session.contract;
  const summary = useMemo(
    () =>
      "allocations" in parsed
        ? fundSummary(parsed.allocations, (t) => feeOf(t, contract.fee.bps), (d) => contract.allocationValue(d))
        : null,
    [parsed, contract],
  );
  // The network fee comes on top: only what is surely missing is refused.
  const missing = summary && balance ? shortfall(summary.total, balance) : {};
  const short = !isEmpty(missing);

  const addMe = () =>
    setList((l) => `${l.trim() ? `${l.trimEnd()}\n` : ""}${props.session.address} ${ada ? 5 : 100}`);

  return (
    <section className="card">
      <h2>New campaign</h2>
      <p className="muted small">
        One allocation UTxO per beneficiary, holding its reward, the 0.25 % fee charged when it
        is claimed, and a small deposit that covers the min-ada of the claim's outputs. Each beneficiary claims
        before the deadline, which starts a linear vesting stream. You can reclaim what is left
        unclaimed after the deadline, and recover a stream once its grace period after vesting
        ends.
      </p>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if ("allocations" in parsed) {
            props.onFund(parsed.allocations, `Fund "${campaign.trim()}" (${parsed.allocations.length})`);
          }
        }}
      >
        <label>
          Campaign name
          <input value={campaign} onChange={(e) => setCampaign(e.target.value)} placeholder="Q4 contributors" />
        </label>
        <label>
          Reward asset{" "}
          <span className="muted small">
            {balanceError
              ? `could not read the wallet balance: ${balanceError}`
              : "ada, or a token this wallet holds"}
          </span>
          <select value={unit} onChange={(e) => setUnit(e.target.value)}>
            <option value="lovelace">
              ada{balance ? ` (${formatAda(balance.lovelace ?? 0n)} ₳ in the wallet)` : ""}
            </option>
            {!ada && !tokens.some((t) => t.unit === unit) && (
              <option value={unit}>{tokenName(asset.policyId, asset.assetName)} (none left)</option>
            )}
            {tokens.map((t) => (
              <option key={t.unit} value={t.unit} title={t.unit}>
                {tokenName(t.policyId, t.assetName)} ({t.quantity.toLocaleString("en-US")} in the wallet)
              </option>
            ))}
          </select>
        </label>
        <label>
          Beneficiaries{" "}
          <span className="muted small">
            one “address {ada ? "ada" : "quantity"}” per line
            {!ada && " (whole token units, no decimals)"}
          </span>
          <textarea
            rows={6}
            value={list}
            onChange={(e) => setList(e.target.value)}
            placeholder={ada ? "addr_test1qz… 25\naddr_test1qp… 10.5" : "addr_test1qz… 1000\naddr_test1qp… 250"}
            spellCheck={false}
          />
        </label>
        <button type="button" className="ghost small" onClick={addMe}>
          + Add my own address (to try it out)
        </button>
        <div className="grid3">
          <label>
            Claim deadline
            <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
          </label>
          <label>
            Vesting duration
            <DurationInput value={vesting} unit={vestingUnit} onValue={setVesting} onUnit={setVestingUnit} />
          </label>
          <label>
            Recovery grace <span className="muted small">after vesting ends</span>
            <DurationInput value={grace} unit={graceUnit} onValue={setGrace} onUnit={setGraceUnit} />
          </label>
        </div>
        {summary && "allocations" in parsed && (
          <dl className="summary">
            <dt>Rewards</dt>
            <dd>{formatValue(summary.reward)}</dd>
            <dt>Fee ({contract.fee.bps / 100} %, paid on claim)</dt>
            <dd>{isEmpty(summary.fee) ? "none (rounds to 0)" : formatValue(summary.fee)}</dd>
            <dt>Min-ada deposit</dt>
            <dd>{formatQuantity("lovelace", summary.deposit)}</dd>
            <dt>
              <strong>Locked</strong>
            </dt>
            <dd>
              <strong>{formatValue(summary.total)}</strong>{" "}
              <span className="muted small">+ network fee</span>
            </dd>
          </dl>
        )}
        <div className="row">
          {"error" in parsed ? (
            <span className="muted">{parsed.error}</span>
          ) : short ? (
            <span className="error">The wallet is short of {formatValue(missing)}.</span>
          ) : (
            <span>
              {parsed.allocations.length} allocation{parsed.allocations.length > 1 ? "s" : ""}. Unclaimed
              allocations come back whole, fee and deposit included.
            </span>
          )}
          <span className="spacer" />
          <button type="submit" disabled={props.blocked || "error" in parsed || short}>
            {props.busy ? "Signing…" : "Fund campaign"}
          </button>
        </div>
      </form>
    </section>
  );
}
