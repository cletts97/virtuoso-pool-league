import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Plus, Timer } from 'lucide-react';
import { useLeague } from '../app/LeagueContext';
import { Avatar, Empty, Modal, PageHeading, Section } from '../components/ui';
import { BadgeArt } from '../components/Achievements';
import { londonDate } from '../domain/bookings';
import {
  parseShootoutSeconds,
  shootoutStandings,
  shootoutTime,
  SHOOTOUT_FOUL_CS,
  SHOOTOUT_RULES_URL,
} from '../domain/shootout';
import type { ShootoutAttempt } from '../domain/types';

export function Shootout() {
  const { state, run, busy } = useLeague();
  const user = state.players.find((p) => p.id === state.currentUserId)!;
  const rows = shootoutStandings(state);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ShootoutAttempt>();
  const [reason, setReason] = useState('');
  const history = (state.shootoutAttempts ?? [])
    .filter((a) => user.role === 'admin' || a.playerId === user.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const name = (id: string) => state.players.find((p) => p.id === id)?.name ?? 'Player';
  return (
    <>
      <PageHeading
        eyebrow="MINIGAME"
        title="6 Red Shootout"
        description="Clear six reds as quickly as you can. Every foul adds five seconds."
        action={
          state.readOnly ? (
            <Link className="button primary" to="/login" state={{ from: '/shootout' }}>
              Sign in to submit a time
            </Link>
          ) : (
            <button
              className="button primary"
              disabled={!user.active || state.shootoutEnabled === false}
              onClick={() => setAdding(true)}
            >
              <Plus size={17} />
              Submit time
            </button>
          )
        }
      />
      {state.shootoutEnabled === false && (
        <p className="action-banner">
          6 Red Shootout is not available yet. Please contact the administrator.
        </p>
      )}
      <div className="shootout-layout">
        <Section
          title="Fastest clearances"
          subtitle="All-time personal bests · Final time includes penalties"
          className="shootout-board"
        >
          <div className="shootout-record">
            <BadgeArt badgeKey="shootout_leader" />
            <div>
              <span className="eyebrow">{rows.length ? 'TIME TO BEAT' : 'SET THE FIRST TIME'}</span>
              <strong>{rows.length ? shootoutTime(rows[0].totalCs) : '—'}</strong>
              <p>
                {rows.length
                  ? rows
                      .filter((r) => r.position === 1)
                      .map((r) => name(r.playerId))
                      .join(' · ')
                  : 'Six reds. One stopwatch.'}
              </p>
            </div>
          </div>
          {rows.length ? (
            <div className="table-scroll">
              <table className="shootout-table">
                <caption className="sr-only">6 Red Shootout leaderboard</caption>
                <thead>
                  <tr>
                    <th>Pos</th>
                    <th>Player</th>
                    <th>Final time</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr
                      key={r.playerId}
                      className={r.playerId === user.id ? 'shootout-self' : undefined}
                    >
                      <td>
                        {r.position === 1 ? <span className="shootout-first">1</span> : r.position}
                      </td>
                      <td>
                        <Link className="participant" to={`/players/${r.playerId}`}>
                          <Avatar id={r.playerId} />
                          <span>
                            <strong>
                              {name(r.playerId)}
                              {r.playerId === user.id ? ' (you)' : ''}
                            </strong>
                            <small>
                              {r.fouls
                                ? `${shootoutTime(r.elapsedCs)} + ${r.fouls} foul${r.fouls === 1 ? '' : 's'}`
                                : 'Clean clearance'}
                            </small>
                          </span>
                        </Link>
                      </td>
                      <td>
                        <strong>{shootoutTime(r.totalCs)}</strong>
                        {r.position === 1 && <BadgeArt badgeKey="shootout_leader" small />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="No times recorded yet">
              Be the first to complete a clearance and submit your time.
            </Empty>
          )}
          <p className="panel-footnote">
            Equal times share a place. The fastest player holds the leader badge; tied leaders share
            it. Times are self-recorded.
          </p>
        </Section>
        <Section
          title="How to play"
          subtitle="Based on the AEBF six-red rules"
          className="shootout-rules"
        >
          <ol>
            <li>
              <strong>Rack six reds.</strong> Use a small triangle: the front ball is on the head
              spot, with the middle ball of the back row on the black spot.
            </li>
            <li>
              <strong>Break and clear.</strong> Start the stopwatch when the cue ball is struck for
              the break. Pot all six reds.
            </li>
            <li>
              <strong>Stop the clock</strong> when the last red leaves the playing surface as it is
              potted. Only submit a completed clearance.
            </li>
            <li>
              <strong>Play legal shots. Add five seconds per foul,</strong> including fouls that
              happen after potting the last red. Enter the stopwatch time and foul count separately;
              we add the penalties.
            </li>
            <li>
              <strong>Wait before shooting.</strong> The cue ball and the red you intend to hit must
              be stationary. Other reds may still be moving.
            </li>
          </ol>
          <p className="field-help">
            Our leaderboard ranks individual timed attempts. The official guide also covers
            head-to-head play.
          </p>
          <a className="text-link" href={SHOOTOUT_RULES_URL} target="_blank" rel="noreferrer">
            Read the full rules and foul guide ↗
          </a>
        </Section>
      </div>
      {!state.readOnly && (
        <Section
          title={user.role === 'admin' ? 'Attempt history' : 'Your attempts'}
          subtitle="Made a mistake? Withdraw the attempt and submit a corrected time."
        >
          {!history.length ? (
            <p className="panel-footnote">No attempts recorded yet.</p>
          ) : (
            <div className="shootout-history">
              {history.map((a) => (
                <div className="shootout-attempt" key={a.id}>
                  <div>
                    <strong>
                      {shootoutTime(a.elapsedCs + a.fouls * SHOOTOUT_FOUL_CS)}
                      {user.role === 'admin' ? ` · ${name(a.playerId)}` : ''}
                    </strong>
                    <p>
                      {a.playedOn.split('-').reverse().join('/')} · Stopwatch{' '}
                      {shootoutTime(a.elapsedCs)} · {a.fouls} foul{a.fouls === 1 ? '' : 's'}
                      {a.status === 'void' ? ' · Withdrawn' : ''}
                    </p>
                    {a.status === 'void' && <small>{a.history.at(-1)?.reason}</small>}
                  </div>
                  {a.status === 'recorded' && (
                    <button
                      className="button secondary small"
                      disabled={busy}
                      onClick={() => {
                        setReason('');
                        setRemoving(a);
                      }}
                    >
                      Withdraw
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Section>
      )}
      {adding && <SubmitTime onClose={() => setAdding(false)} />}
      {removing && (
        <Modal title="Withdraw this attempt?" onClose={() => setRemoving(undefined)}>
          <form
            className="form-stack"
            onSubmit={async (e) => {
              e.preventDefault();
              if (
                await run({ type: 'voidShootout', id: removing.id, reason }, 'Attempt withdrawn.')
              )
                setRemoving(undefined);
            }}
          >
            <p className="muted">
              Remove {shootoutTime(removing.elapsedCs + removing.fouls * SHOOTOUT_FOUL_CS)} from{' '}
              {name(removing.playerId)}’s records. Their next best time will count instead, and the
              leader badge will update.
            </p>
            <label>
              Reason
              <textarea
                required
                minLength={3}
                maxLength={300}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="form-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => setRemoving(undefined)}
              >
                No, keep it
              </button>
              <button disabled={busy} className="button danger">
                Yes, withdraw
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

function SubmitTime({ onClose }: { onClose(): void }) {
  const { run, busy } = useLeague();
  const [seconds, setSeconds] = useState('');
  const [fouls, setFouls] = useState('0');
  const [playedOn, setPlayedOn] = useState(londonDate());
  const [error, setError] = useState('');
  let elapsed: number | undefined;
  try {
    elapsed = parseShootoutSeconds(seconds);
  } catch {
    /* Incomplete entry. */
  }
  const foulCount = Number(fouls);
  const validFouls = /^\d+$/.test(fouls) && foulCount <= 100;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    try {
      const elapsedCs = parseShootoutSeconds(seconds);
      if (!validFouls) throw new Error('Enter a whole-number foul count between 0 and 100.');
      if (
        await run(
          {
            type: 'submitShootout',
            id: crypto.randomUUID(),
            elapsedCs,
            fouls: foulCount,
            playedOn,
          },
          'Your shootout time has been recorded.',
        )
      )
        onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Check the time and try again.');
    }
  };
  return (
    <Modal title="Submit a shootout time" onClose={onClose}>
      <form className="form-stack" onSubmit={submit}>
        <p className="muted">
          Enter your completed clearance. Use the original stopwatch time before adding any foul
          penalties.
        </p>
        <label>
          Stopwatch time (seconds)
          <input
            autoFocus
            required
            type="text"
            inputMode="decimal"
            placeholder="45.71"
            value={seconds}
            onChange={(e) => setSeconds(e.target.value)}
          />
        </label>
        <div className="form-grid">
          <label>
            Fouls
            <input
              required
              type="number"
              min={0}
              max={100}
              step={1}
              value={fouls}
              onChange={(e) => setFouls(e.target.value)}
            />
          </label>
          <label>
            Date played
            <input
              required
              type="date"
              max={londonDate()}
              value={playedOn}
              onChange={(e) => setPlayedOn(e.target.value)}
            />
          </label>
        </div>
        <output className="shootout-total" aria-live="polite">
          <Timer size={22} />
          <span>
            Final time
            <strong>
              {elapsed && validFouls ? shootoutTime(elapsed + foulCount * SHOOTOUT_FOUL_CS) : '—'}
            </strong>
            <small>
              {validFouls
                ? `${foulCount} foul${foulCount === 1 ? '' : 's'} × 5.00s penalty`
                : 'Enter the foul count'}
            </small>
          </span>
        </output>
        <p className="field-help">
          Your time appears immediately. A personal best can change the leaderboard and current
          leader badge.
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={onClose}>
            Cancel
          </button>
          <button disabled={busy} className="button primary">
            Submit time
          </button>
        </div>
      </form>
    </Modal>
  );
}
