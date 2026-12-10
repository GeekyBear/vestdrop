import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ACTION_MARGIN_MS,
  connect,
  errorMessage,
  explorerTx,
  fetchState,
  type InstalledWallet,
  installedWallets,
  LOWER_BOUND_LAG_MS,
  lowerBoundNow,
  NETWORK,
  type Session,
  signAndSubmit,
} from "./chain";
import { FundForm } from "./FundForm";
import {
  type Allocation,
  allocationPhase,
  decodeAllocations,
  decodeStreams,
  formatReward,
  formatValue,
  hexToUtf8,
  isEmpty,
  isUnderfunded,
  refOf,
  relative,
  type Stream,
  streamProgress,
  valueOf,
  walletView,
} from "./model";

type Tab = "receive" | "fund" | "manage";

interface TxNote {
  label: string;
  hash?: string;
  /** Of a submitted transaction. */
  status?: "pending" | "included" | "unknown";
  error?: string;
  at: number;
}

const short = (s: string, head = 10, tail = 6) =>
  s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;

const when = (t: number) =>
  new Date(t).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function App() {
  const now = useNow(5_000);
  const [wallets, setWallets] = useState<InstalledWallet[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  // Lower-bound actions (Withdraw, Recover, Reclaim) are offered by the lower
  // bound a transaction would get now, read from the chain tip; until it is
  // read, by the wall clock minus a margin (see ACTION_MARGIN_MS).
  const [lowerBound, setLowerBound] = useState<number | null>(null);
  const settled = lowerBound ?? now - ACTION_MARGIN_MS;
  const [connecting, setConnecting] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("receive");
  const [state, setState] = useState<{ allocations: Allocation[]; streams: Stream[] } | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<TxNote[]>([]);
  // A submitted transaction not yet in a block. Other actions wait for it: a
  // wallet may still offer the UTxOs it spends, and the lists are stale.
  const [pending, setPending] = useState<string | null>(null);
  const locked = busy !== null || pending !== null;

  // Extensions inject window.cardano asynchronously: look again for a moment.
  useEffect(() => {
    setWallets(installedWallets());
    const id = setInterval(() => setWallets(installedWallets()), 1_000);
    const stop = setTimeout(() => clearInterval(id), 5_000);
    return () => {
      clearInterval(id);
      clearTimeout(stop);
    };
  }, []);

  const refresh = useCallback(async (s: Session) => {
    setLoading(true);
    setLoadError(null);
    try {
      const raw = await fetchState(s);
      setState({
        allocations: decodeAllocations(raw.allocations),
        streams: decodeStreams(raw.streams),
      });
    } catch (e) {
      setLoadError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!session) return;
    let live = true;
    const read = () =>
      lowerBoundNow(session).then(
        (t) => live && setLowerBound(t),
        () => undefined, // keep the last value (or the wall-clock fallback)
      );
    void read();
    const id = setInterval(read, 10_000);
    return () => {
      live = false;
      clearInterval(id);
      setLowerBound(null);
    };
  }, [session]);

  useEffect(() => {
    if (!session) return;
    void refresh(session);
    const id = setInterval(() => void refresh(session), 30_000);
    return () => clearInterval(id);
  }, [session, refresh]);

  const onConnect = async (w: InstalledWallet) => {
    setConnecting(w.name);
    setConnectError(null);
    try {
      setSession(await connect(w));
    } catch (e) {
      setConnectError(errorMessage(e));
    } finally {
      setConnecting(null);
    }
  };

  /** Build, sign and submit; note the result; refresh once it is in a block. */
  const run = async (
    key: string,
    label: string,
    build: () => Promise<Parameters<typeof signAndSubmit>[0]>,
  ) => {
    if (!session || locked) return;
    const at = Date.now();
    const note = (n: Partial<TxNote>) =>
      setNotes((all) => {
        const rest = all.filter((m) => m.at !== at);
        const cur = all.find((m) => m.at === at) ?? { label, at };
        return [{ ...cur, ...n }, ...rest].slice(0, 8);
      });
    setBusy(key);
    let submitted: Awaited<ReturnType<typeof signAndSubmit>>;
    try {
      submitted = await signAndSubmit(await build());
    } catch (e) {
      note({ error: errorMessage(e) });
      setBusy(null);
      return;
    }
    setBusy(null);
    setPending(submitted.hash);
    note({ hash: submitted.hash, status: "pending" });
    try {
      await submitted.included;
      note({ status: "included" });
    } catch {
      note({ status: "unknown" });
    } finally {
      setPending(null);
      void refresh(session);
    }
  };

  const view = useMemo(
    () => (session && state ? walletView(state.allocations, state.streams, session.credential) : null),
    [session, state],
  );

  return (
    <div className="page">
      <header className="top">
        <div className="brand">
          <span className="logo">▲</span> vestdrop
          <span className="net">{NETWORK}</span>
        </div>
        {session && (
          <div className="who">
            <span className="wallet-name">{session.walletName}</span>
            <code title={session.address}>{short(session.address, 14, 8)}</code>
            <button className="ghost" onClick={() => { setSession(null); setState(null); }}>
              Disconnect
            </button>
          </div>
        )}
      </header>

      {!session ? (
        <main className="intro">
          <h1>Vested reward campaigns</h1>
          <p className="lead">
            A funder locks one allocation per beneficiary. Claiming it does not pay out at once: it
            opens a linear vesting stream. Unclaimed allocations go back to the funder after the
            deadline.
          </p>
          <section className="card">
            <h2>Connect a {NETWORK} wallet</h2>
            {wallets.length === 0 ? (
              <p className="muted">
                No CIP-30 wallet found. Install Lace, Eternl or another Cardano wallet extension and
                switch it to {NETWORK}.
              </p>
            ) : (
              <div className="wallets">
                {wallets.map((w) => (
                  <button key={w.id} onClick={() => void onConnect(w)} disabled={connecting !== null}>
                    {w.icon && <img src={w.icon} alt="" />}
                    {connecting === w.name ? "Connecting…" : w.name}
                  </button>
                ))}
              </div>
            )}
            {connectError && <p className="error">{connectError}</p>}
          </section>
        </main>
      ) : (
        <main>
          <nav className="tabs">
            {(
              [
                ["receive", `My rewards${view ? ` (${view.toClaim.length + view.receiving.length})` : ""}`],
                ["fund", "New campaign"],
                ["manage", `Funded by me${view ? ` (${view.funded.length + view.locked.length})` : ""}`],
              ] as [Tab, string][]
            ).map(([t, label]) => (
              <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
                {label}
              </button>
            ))}
            <span className="spacer" />
            <button className="ghost" onClick={() => void refresh(session)} disabled={loading}>
              {loading ? "Loading…" : "Refresh"}
            </button>
          </nav>

          {loadError && <p className="error">Could not read the chain: {loadError}</p>}

          {notes.length > 0 && (
            <ul className="notes">
              {notes.map((n) => (
                <li key={n.at} className={n.error ? "bad" : "good"}>
                  <strong>{n.label}</strong>{" "}
                  {n.hash ? (
                    <>
                      <a href={explorerTx(n.hash)} target="_blank" rel="noreferrer">
                        {short(n.hash)}
                      </a>{" "}
                      {n.status === "pending" && (
                        <span className="muted">submitted, waiting for a block…</span>
                      )}
                      {n.status === "included" && <span>in a block ✓</span>}
                      {n.status === "unknown" && (
                        <span className="muted">not seen in a block yet: check the explorer</span>
                      )}
                    </>
                  ) : (
                    <span>failed: {n.error}</span>
                  )}
                  <button className="x" onClick={() => setNotes((all) => all.filter((m) => m !== n))}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}

          {tab === "fund" && (
            <FundForm
              session={session}
              busy={busy === "fund"}
              blocked={locked}
              onFund={(allocations, label) =>
                run("fund", label, () => session.contract.fund(allocations))
              }
            />
          )}

          {tab !== "fund" && !view && <p className="muted">Reading the chain…</p>}

          {tab === "receive" && view && (
            <>
              <section className="card">
                <h2>Allocations to claim</h2>
                <p className="muted small">
                  Anyone can create an allocation with any campaign name: check the funding
                  transaction before trusting one.
                </p>
                {view.toClaim.length === 0 ? (
                  <p className="empty">No allocation for this wallet.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Campaign</th>
                        <th className="num">Reward</th>
                        <th>Vests over</th>
                        <th>Claim before</th>
                        <th>Funded in</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {view.toClaim.map((a) => {
                        const open = allocationPhase(a.datum, now) === "open";
                        const key = refOf(a.utxo);
                        return (
                          <tr key={key}>
                            <td>{hexToUtf8(a.datum.campaignId) || <span className="muted">—</span>}</td>
                            <td className="num">
                              {formatReward(a.datum.reward)}
                              {isUnderfunded(a) && <span className="warn" title={`Holds less than its reward (${formatValue(valueOf(a.utxo))}): you pay the difference`}> !</span>}
                            </td>
                            <td>{fmtDur(a.datum.vestingDuration)}</td>
                            <td>
                              {when(a.datum.claimDeadline)}
                              <div className="muted small">{relative(a.datum.claimDeadline, now)}</div>
                            </td>
                            <td>
                              <a href={explorerTx(a.utxo.input.txHash)} target="_blank" rel="noreferrer">
                                {short(a.utxo.input.txHash, 8, 4)}
                              </a>
                            </td>
                            <td className="act">
                              {open ? (
                                <button
                                  disabled={locked}
                                  onClick={() =>
                                    run(key, "Claim", async () => (await session.contract.claim(a.utxo)).tx)
                                  }
                                >
                                  {busy === key ? "Signing…" : "Claim"}
                                </button>
                              ) : (
                                <span className="pill">expired</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="card">
                <h2>My vesting streams</h2>
                {view.receiving.length === 0 ? (
                  <p className="empty">No stream pays this wallet yet. Claim an allocation to open one.</p>
                ) : (
                  <div className="streams">
                    {view.receiving.map((s) => (
                      <StreamCard key={refOf(s.utxo)} stream={s} now={now}>
                        {(p) => (
                          <button
                            disabled={locked || isEmpty(p.claimable) || settled <= s.datum.startTime}
                            onClick={() =>
                              run(refOf(s.utxo), "Withdraw vested", () => session.contract.claimStream(s.utxo, { lagMs: LOWER_BOUND_LAG_MS }))
                            }
                          >
                            {busy === refOf(s.utxo)
                              ? "Signing…"
                              : now > s.datum.startTime && settled <= s.datum.startTime
                                ? "Waiting for the chain to reach the start…"
                                : `Withdraw ~${formatValue(p.claimable)}`}
                          </button>
                        )}
                      </StreamCard>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {tab === "manage" && view && (
            <>
              <section className="card">
                <div className="row">
                  <h2>Allocations I funded</h2>
                  <span className="spacer" />
                  <ReclaimAll
                    expired={view.funded.filter((a) => allocationPhase(a.datum, settled) === "expired")}
                    busy={busy}
                    locked={locked}
                    onReclaim={(utxos) =>
                      run("reclaim-all", `Reclaim ${utxos.length}`, () => session.contract.reclaim(utxos, { lagMs: LOWER_BOUND_LAG_MS }))
                    }
                  />
                </div>
                {view.funded.length === 0 ? (
                  <p className="empty">Nothing unclaimed. Claimed allocations show up below as streams.</p>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Campaign</th>
                        <th>Beneficiary</th>
                        <th className="num">Reward</th>
                        <th>Deadline</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {view.funded.map((a) => {
                        const key = refOf(a.utxo);
                        const expired = allocationPhase(a.datum, settled) === "expired";
                        const closing = !expired && allocationPhase(a.datum, now) === "expired";
                        return (
                          <tr key={key}>
                            <td>{hexToUtf8(a.datum.campaignId)}</td>
                            <td>
                              <code title={a.datum.beneficiary.hash}>{short(a.datum.beneficiary.hash, 8, 4)}</code>
                            </td>
                            <td className="num">{formatReward(a.datum.reward)}</td>
                            <td>
                              {when(a.datum.claimDeadline)}
                              <div className="muted small">{relative(a.datum.claimDeadline, now)}</div>
                            </td>
                            <td className="act">
                              {expired ? (
                                <button
                                  disabled={locked}
                                  onClick={() => run(key, "Reclaim", () => session.contract.reclaim([a.utxo], { lagMs: LOWER_BOUND_LAG_MS }))}
                                >
                                  {busy === key ? "Signing…" : "Reclaim"}
                                </button>
                              ) : closing ? (
                                <span className="pill">reclaimable soon</span>
                              ) : (
                                <span className="pill open">claimable</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="card">
                <h2>Streams from my allocations</h2>
                {view.locked.length === 0 ? (
                  <p className="empty">No stream locked by this wallet.</p>
                ) : (
                  <div className="streams">
                    {view.locked.map((s) => (
                      <StreamCard key={refOf(s.utxo)} stream={s} now={now} showBeneficiary>
                        {(p) =>
                          settled >= s.datum.recoveryTime ? (
                            <button
                              disabled={locked}
                              onClick={() =>
                                run(refOf(s.utxo), "Cancel stream", () => session.contract.cancelStream(s.utxo, { lagMs: LOWER_BOUND_LAG_MS }))
                              }
                            >
                              {busy === refOf(s.utxo) ? "Signing…" : `Recover ${formatValue(p.held)}`}
                            </button>
                          ) : (
                            <span className="muted small">
                              Recoverable {relative(s.datum.recoveryTime + ACTION_MARGIN_MS, now)}
                            </span>
                          )
                        }
                      </StreamCard>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </main>
      )}

      <footer>
        Reward allocation + ContractsLibrary linear vesting · {NETWORK} · test funds only
      </footer>
    </div>
  );
}

const fmtDur = (ms: number) => {
  const days = ms / 86_400_000;
  if (days >= 1) return `${+days.toFixed(1)} d`;
  const hours = ms / 3_600_000;
  if (hours >= 1) return `${+hours.toFixed(1)} h`;
  return `${Math.round(ms / 60_000)} min`;
};

const RECLAIM_BATCH = 10;

function ReclaimAll(props: {
  expired: Allocation[];
  busy: string | null;
  locked: boolean;
  onReclaim: (utxos: Allocation["utxo"][]) => void;
}) {
  if (props.expired.length < 2) return null;
  const batch = props.expired.slice(0, RECLAIM_BATCH);
  return (
    <button disabled={props.locked} onClick={() => props.onReclaim(batch.map((a) => a.utxo))}>
      {props.busy === "reclaim-all" ? "Signing…" : `Reclaim ${batch.length} expired`}
    </button>
  );
}

function StreamCard(props: {
  stream: Stream;
  now: number;
  showBeneficiary?: boolean;
  children: (p: ReturnType<typeof streamProgress>) => React.ReactNode;
}) {
  const { stream: s, now } = props;
  const p = streamProgress(s, now);
  const started = now >= s.datum.startTime;
  // The bar follows the bundle's first asset; every asset vests on the same schedule.
  const lead = p.assets[0];
  return (
    <div className="stream">
      <div className="stream-head">
        <span className="amount">{formatReward(s.datum.vesting)}</span>
        <span className="muted small">
          {started ? `${Math.floor(p.fraction * 100)}% vested` : `starts ${relative(s.datum.startTime, now)}`}
        </span>
      </div>
      <div className="bar" aria-label="vested">
        {lead && (
          <>
            <div className="withdrawn" style={{ width: pct(lead.withdrawn, lead.asset.total) }} />
            <div className="vested" style={{ width: pct(lead.vested - lead.withdrawn, lead.asset.total) }} />
          </>
        )}
      </div>
      <dl>
        <dt>Withdrawn</dt>
        <dd>{formatValue(p.withdrawn)}</dd>
        <dt>Still locked</dt>
        <dd>{formatValue(p.held)}</dd>
        <dt>Vests from</dt>
        <dd>{when(s.datum.startTime)}</dd>
        <dt>Fully vested</dt>
        <dd>{when(s.datum.endTime)}</dd>
        {props.showBeneficiary && (
          <>
            <dt>Beneficiary</dt>
            <dd>
              <code>{short(s.datum.beneficiary.hash, 8, 4)}</code>
            </dd>
          </>
        )}
        <dt>Funder may recover</dt>
        <dd>{when(s.datum.recoveryTime)}</dd>
      </dl>
      <div className="stream-foot">
        <a href={explorerTx(s.utxo.input.txHash)} target="_blank" rel="noreferrer" className="small">
          last tx {short(s.utxo.input.txHash, 8, 4)}
        </a>
        {props.children(p)}
      </div>
    </div>
  );
}

const pct = (part: bigint, total: bigint) =>
  total <= 0n ? "0%" : `${Math.max(0, Math.min(100, Number((part * 10_000n) / total) / 100))}%`;
