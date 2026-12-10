import { useMemo, useState } from "react";
import { type AllocationDatum, keyCredentialOf } from "vestdrop-off-chain";

import { NETWORK_ID, type Session } from "./chain";
import { formatAda, parseBeneficiaries, utf8ToHex } from "./model";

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
  const [list, setList] = useState("");
  const [deadline, setDeadline] = useState(toLocalInput(Date.now() + UNIT_MS.d));
  const [vesting, setVesting] = useState("7");
  const [vestingUnit, setVestingUnit] = useState<Unit>("d");
  const [grace, setGrace] = useState("30");
  const [graceUnit, setGraceUnit] = useState<Unit>("d");

  const parsed = useMemo((): { error: string } | { allocations: AllocationDatum[] } => {
    try {
      if (!campaign.trim()) return { error: "Name the campaign." };
      const rows = parseBeneficiaries(list);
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
          reward: [{ policyId: "", assetName: "", total: amount }],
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
  }, [campaign, list, deadline, vesting, vestingUnit, grace, graceUnit, props.session.credential]);

  const total =
    "allocations" in parsed ? parsed.allocations.reduce((s, a) => s + a.reward[0]!.total, 0n) : 0n;

  const addMe = () =>
    setList((l) => `${l.trim() ? `${l.trimEnd()}\n` : ""}${props.session.address} 5`);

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
          Beneficiaries <span className="muted small">one “address ada” per line</span>
          <textarea
            rows={6}
            value={list}
            onChange={(e) => setList(e.target.value)}
            placeholder={"addr_test1qz… 25\naddr_test1qp… 10.5"}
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
        <div className="row">
          {"error" in parsed ? (
            <span className="muted">{parsed.error}</span>
          ) : (
            <span>
              {parsed.allocations.length} allocation{parsed.allocations.length > 1 ? "s" : ""},{" "}
              <strong>{formatAda(total)} ₳</strong> plus fees
            </span>
          )}
          <span className="spacer" />
          <button type="submit" disabled={props.blocked || "error" in parsed}>
            {props.busy ? "Signing…" : "Fund campaign"}
          </button>
        </div>
      </form>
    </section>
  );
}
