import { resultLabel, resultStatus } from '../domain/recentResults';
import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { BookOpen, Clock3, Trophy, Timer } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useClock } from '../app/useClock';
import { liveMode } from '../auth/client';
import { browserRepository } from '../data/browserRepository';
import type { DisplaySnapshot } from '../data/display';
import { bookingDayLabel, bookingLabel, londonDate, londonTime } from '../domain/bookings';
import { weekLabel } from '../domain/rules';
import { RuleReminders } from '../components/RuleReminders';
import { BadgeArt } from '../components/Achievements';
import { shootoutTime } from '../domain/shootout';
import { BADGES } from '../domain/badges';

const bookingUrl = new URL(
  '/bookings',
  import.meta.env.VITE_PUBLIC_APP_URL || window.location.origin,
).href;

export function Display() {
  const [data, setData] = useState<DisplaySnapshot>();
  const [error, setError] = useState('');
  const [compact, setCompact] = useState(window.innerHeight < 850);
  useEffect(() => {
    const resize = () => setCompact(window.innerHeight < 850);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const now = useClock();
  useEffect(() => {
    let alive = true;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing || document.hidden) return;
      refreshing = true;
      try {
        const next = await browserRepository.loadDisplay();
        if (alive) {
          setData(next);
          setError('');
        }
      } catch {
        if (alive) setError('Live data unavailable · Automatically retrying');
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    const refreshEvent = () => void refresh();
    window.addEventListener('storage', refreshEvent);
    window.addEventListener('focus', refreshEvent);
    document.addEventListener('visibilitychange', refreshEvent);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener('storage', refreshEvent);
      window.removeEventListener('focus', refreshEvent);
      document.removeEventListener('visibilitychange', refreshEvent);
    };
  }, []);
  const bookings =
    data?.bookings.filter(
      (b) => Date.parse(b.endAt) > now.getTime() && londonDate(b.startAt) === londonDate(now),
    ) ?? [];
  const current = bookings.find((b) => Date.parse(b.startAt) <= now.getTime());
  const upcoming = bookings.filter((b) => Date.parse(b.startAt) > now.getTime());
  const nextBooking = upcoming[0];
  const shootoutSize = compact || data?.shootout?.rows.some((r) => r.name.length > 28) ? 3 : 5;
  const shootoutPages = Math.max(1, Math.ceil((data?.shootout?.rows.length ?? 0) / shootoutSize));
  const shootoutPage = Math.floor(now.getTime() / 15000) % shootoutPages;
  const resultSize = data?.results.some((r) => r.home.length + r.away.length > 80) ? 1 : 2;
  const resultPages = Math.max(1, Math.ceil((data?.results.length ?? 0) / resultSize));
  const resultPage = Math.floor(now.getTime() / 15000) % resultPages;
  const fixtureSize = data?.fixtures.some((f) => f.home.length + f.away.length > 80) ? 1 : 2;
  const fixturePages = Math.max(1, Math.ceil((data?.fixtures.length ?? 0) / fixtureSize));
  const fixturePage = Math.floor(now.getTime() / 15000) % fixturePages;
  const standingSize = data?.standings.some((r) => r.name.length > 28)
    ? compact
      ? 8
      : 12
    : compact
      ? 10
      : 18;
  const standingPages = Math.max(1, Math.ceil((data?.standings.length ?? 0) / standingSize));
  const standingPage = Math.floor(now.getTime() / 15000) % standingPages;
  const config = data?.config;
  const open =
    config &&
    config.weekdays.includes(new Date(`${londonDate(now)}T12:00:00Z`).getUTCDay()) &&
    londonTime(now) >= config.opensAt &&
    londonTime(now) < config.closesAt;
  const stale = !!error || (!!data && now.getTime() - Date.parse(data.fetchedAt) > 90_000);
  return (
    <main className="tv-display" data-theme="dark">
      <header className="tv-header">
        <div className="tv-brand">
          <img src="/brand/virtuoso-gradient.png" alt="Virtuoso" />
          <span>
            POOL LEAGUE <i /> THE TABLE LIVE
          </span>
        </div>
        <div className="tv-header-actions">
          <Link className="button secondary tv-rules-link" to="/">
            Dashboard
          </Link>
          <Link className="button secondary tv-rules-link" to="/rules?from=display">
            <BookOpen size={20} />
            Rules
          </Link>
          <div className="tv-clock">
            <strong>{londonTime(now)}</strong>
            <span>{bookingDayLabel(londonDate(now))} · London</span>
          </div>
        </div>
      </header>
      <div className="tv-grid">
        <section className="tv-table" aria-label="Table availability and bookings">
          <section className={`tv-current ${current ? 'occupied' : ''}`}>
            <div className="eyebrow">
              <span className="live-dot" />
              {stale
                ? 'UPDATES INTERRUPTED'
                : current
                  ? 'ON THE TABLE'
                  : open
                    ? 'TABLE AVAILABLE'
                    : 'OUTSIDE OFFICE HOURS'}
            </div>
            <h1 className={current && current.owner.length > 28 ? 'tv-long-name' : undefined}>
              {!data
                ? 'Loading table information…'
                : stale
                  ? 'Checking availability…'
                  : current
                    ? current.owner
                    : open
                      ? 'The table is free.'
                      : 'Outside office hours'}
            </h1>
            {current ? (
              <>
                <p className="tv-game-type">{bookingLabel(current)}</p>
                {current.participants.length > 0 && (
                  <p className="tv-participants">
                    {current.participants.join(current.kind === 'league' ? ' v ' : ' · ')}
                  </p>
                )}
                <div className="tv-countdown">
                  <strong>
                    {Math.max(0, Math.ceil((Date.parse(current.endAt) - now.getTime()) / 60000))}
                  </strong>
                  <span>
                    minutes remaining
                    <br />
                    {londonTime(current.startAt)}–{londonTime(current.endAt)}
                  </span>
                </div>
              </>
            ) : (
              <p className="tv-free-message">
                {open ? 'Scan the code to book a time.' : 'Bookings resume during office hours.'}
              </p>
            )}
            <section className="tv-next" aria-label="Upcoming table bookings">
              <h2>
                <Clock3 size={16} />
                Next on the table
              </h2>
              {nextBooking ? (
                <div className="tv-booking-row">
                  <strong>{londonTime(nextBooking.startAt)}</strong>
                  <div>
                    <h3>{nextBooking.owner}</h3>
                    <p>
                      {bookingLabel(nextBooking)} · {nextBooking.duration} min
                    </p>
                    {!!nextBooking.participants.length && (
                      <small>{nextBooking.participants.join(' · ')}</small>
                    )}
                  </div>
                </div>
              ) : (
                <p className="tv-empty">No more bookings today.</p>
              )}
            </section>
            <div className="tv-current-foot">
              {config
                ? `Office hours ${config.opensAt}–${config.closesAt}`
                : 'Loading office hours'}
              <span>Shared office pool table</span>
            </div>
          </section>
        </section>
        <section className="tv-panel tv-shootout" aria-label="6 Red Shootout leaderboard">
          <div className="tv-section-title">
            <h2>
              <Timer size={22} />6 Red Shootout
            </h2>
            <span>
              Fastest personal bests
              {shootoutPages > 1 ? ` · ${shootoutPage + 1}/${shootoutPages}` : ''}
            </span>
          </div>
          {data?.shootout?.rows.length ? (
            <table>
              <caption className="sr-only">6 Red Shootout leaderboard</caption>
              <thead>
                <tr>
                  <th>Pos</th>
                  <th>Player</th>
                  <th>Time</th>
                </tr>
              </thead>
              <tbody>
                {data.shootout.rows
                  .slice(shootoutPage * shootoutSize, (shootoutPage + 1) * shootoutSize)
                  .map((r) => (
                    <tr key={[r.playerId, r.partnerId].filter(Boolean).sort().join('/')}>
                      <td>{r.position}</td>
                      <td>
                        <div className="tv-player-with-badges">
                          <span className="tv-player-name">{r.name}</span>
                          {r.position === 1 && <BadgeArt badgeKey="shootout_leader" small />}
                        </div>
                      </td>
                      <td>{shootoutTime(r.totalCs)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          ) : (
            <p className="tv-empty">
              {data?.shootout?.enabled === false
                ? 'Shootout is not available yet.'
                : 'No times recorded yet.'}
            </p>
          )}
          <Link className="tv-shootout-link" to="/shootout">
            Clear six reds · Record your time in the app
          </Link>
        </section>
        <section
          className={`tv-panel tv-standings${standingSize === 18 && (data?.standings.length ?? 0) > 14 ? ' tv-standings-dense' : ''}`}
        >
          <div className="tv-section-title">
            <h2>
              <Trophy size={22} />
              League standings
            </h2>
            <span>
              {data?.season?.name ?? 'No published season'}
              {standingPages > 1 ? ` · ${standingPage + 1}/${standingPages}` : ''}
            </span>
          </div>
          <table>
            <caption className="sr-only">League standings</caption>
            <thead>
              <tr>
                <th>Pos</th>
                <th>Player</th>
                <th>P</th>
                <th>W</th>
                <th>L</th>
                <th>+/-</th>
              </tr>
            </thead>
            <tbody>
              {data?.standings
                .slice(standingPage * standingSize, (standingPage + 1) * standingSize)
                .map((r) => (
                  <tr key={r.id} className={r.qualifying ? 'tv-qualified' : ''}>
                    <td>{r.position}</td>
                    <td className={r.name.length > 28 ? 'tv-long-name' : undefined}>
                      <div className="tv-player-with-badges">
                        <span className="tv-player-name">{r.name}</span>
                        {!!r.badges?.length && (
                          <span className="achievement-strip" aria-label="Achievements">
                            {r.badges.slice(0, 3).map((key) => (
                              <span key={key} title={BADGES[key].name}>
                                <BadgeArt badgeKey={key} small />
                              </span>
                            ))}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>{r.played}</td>
                    <td>{r.won}</td>
                    <td>{r.lost}</td>
                    <td
                      className={
                        r.difference > 0 ? 'positive' : r.difference < 0 ? 'negative' : undefined
                      }
                    >
                      {r.difference > 0 ? '+' : ''}
                      {r.difference}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          {!data?.standings.length && (
            <p className="muted">Standings will appear when a season is published.</p>
          )}
          <p className="tv-legend">
            <span className="qualification-dot" />
            {data?.season?.locked
              ? 'Confirmed playoff qualifiers'
              : 'Top four · Provisional qualification'}
          </p>
        </section>
        <section className="tv-panel tv-results">
          <div className="tv-result-column">
            <div className="tv-section-title">
              <h2>Recent results</h2>
              <span>League & casual · Unconfirmed scores may change</span>
            </div>
            {data?.results
              .slice(resultPage * resultSize, (resultPage + 1) * resultSize)
              .map((r) => (
                <div className="tv-result-entry" key={r.kind + r.id}>
                  <div className="tv-result">
                    <span>{r.home}</span>
                    <strong>
                      {r.homeScore}
                      <i>:</i>
                      {r.awayScore}
                    </strong>
                    <span>{r.away}</span>
                  </div>
                  <small className="recent-result-meta">
                    {resultLabel(r)} · <span data-status={r.status}>{resultStatus(r)}</span>
                  </small>
                </div>
              ))}
            {!data?.results.length && <p className="tv-empty">No results submitted yet.</p>}
          </div>
          <div className="tv-result-column">
            <h2 className="tv-fixtures-title">Upcoming fixtures</h2>
            {data?.fixtures
              .slice(fixturePage * fixtureSize, (fixturePage + 1) * fixtureSize)
              .map((f) => (
                <div className="tv-fixture" key={f.id}>
                  <strong>
                    {f.home} <span>v</span> {f.away}
                  </strong>
                  <small>
                    {f.bookedAt
                      ? `Table booked · ${bookingDayLabel(londonDate(f.bookedAt))} ${londonTime(f.bookedAt)}`
                      : `${weekLabel(f.dueDate)} · Table not reserved`}
                  </small>
                </div>
              ))}
            {!data?.fixtures.length && <p className="tv-empty">No upcoming league fixtures.</p>}
          </div>
        </section>
        <aside className="tv-qr">
          <QRCodeSVG
            value={bookingUrl}
            size={172}
            marginSize={4}
            level="M"
            title="Scan to book the pool table"
          />
          <div>
            <h2>Book the table</h2>
            <p>Scan to reserve the table</p>
            <span>League and casual bookings.</span>
          </div>
        </aside>
        <RuleReminders display />
      </div>
      <footer className="tv-footer">
        <span>
          {stale
            ? error || 'Data may be out of date · Automatically refreshing'
            : data
              ? `Updated ${londonTime(data.fetchedAt)} · Refreshes every 30 seconds`
              : 'Connecting…'}
        </span>
        <span>{liveMode ? 'Virtuoso · Shared office table' : 'Demo · Browser-local data'}</span>
        <span>Fixtures, results and bookings.</span>
      </footer>
    </main>
  );
}
