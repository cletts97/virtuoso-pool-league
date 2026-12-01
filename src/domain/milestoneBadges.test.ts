import { describe, expect, it } from 'vitest';
import { createSeed } from '../data/seed';
import { executeCommand } from '../data/commands';
import { synchronizeBadges } from '../data/badgeCommands';
import { earnedBadges } from './badges';
import { milestoneBadgeTargets } from './milestoneBadges';
import type { Fixture, LeagueState } from './types';

function league() {
  const state = createSeed('2026-11-16');
  state.seasons = [state.seasons[0]];
  state.seasons[0].status = 'regular';
  state.seasons[0].qualifiers = [];
  state.fixtures = [];
  state.casualResults = [];
  state.badgeAwards = [];
  state.badgesEnabled = true;
  return state;
}
function match(state: LeagueState, index: number, won = true): Fixture {
  const at = `2026-11-${String(index + 1).padStart(2, '0')}T09:00:00Z`;
  return {
    id: `game-${index}`,
    seasonId: state.seasons[0].id,
    homeId: 'entry-p01',
    awayId: `entry-p${String(index + 2).padStart(2, '0')}`,
    round: 11 - index,
    dueDate: '2026-11-30',
    stage: 'regular',
    bestOf: 3,
    status: 'confirmed',
    score: won ? { home: 2, away: 0 } : { home: 0, away: 2 },
    history: [
      { id: `submitted-${index}`, action: 'submitted', actorId: 'p01', at },
      { id: `approved-${index}`, action: 'approved', actorId: 'p02', at: '2026-12-01T12:00:00Z' },
    ],
  };
}
const keys = (state: LeagueState) => earnedBadges(state, 'p01').map((a) => a.badgeKey);
describe('career achievements', () => {
  it('backfills five wins in original submission order, retains the badge after a loss, and awards it once', () => {
    const s = league();
    s.fixtures = Array.from({ length: 6 }, (_, i) => match(s, i, i < 5)).reverse();
    synchronizeBadges(s);
    expect(keys(s)).toContain('unbeaten_five');
    // PostgreSQL returns null for the season of a career award.
    Object.assign(s.badgeAwards![0], { seasonId: null });
    synchronizeBadges(s);
    expect(s.badgeAwards!.filter((a) => a.badgeKey === 'unbeaten_five')).toHaveLength(1);
    s.fixtures.find((f) => f.id === 'game-2')!.score = { home: 0, away: 2 };
    synchronizeBadges(s);
    expect(keys(s)).not.toContain('unbeaten_five');
    const award = s.badgeAwards!.find((a) => a.badgeKey === 'unbeaten_five')!;
    expect(award.status).toBe('revoked');
    expect(award.history.at(-1)?.actorId).toBeNull();
    s.fixtures.find((f) => f.id === 'game-2')!.score = { home: 2, away: 0 };
    synchronizeBadges(s);
    expect(keys(s)).toContain('unbeaten_five');
    expect(award.history).toHaveLength(3);
  });
  it('a confirmed loss breaks the run; pending, invalid, duplicate and draft results do not count', () => {
    const s = league();
    s.fixtures = Array.from({ length: 6 }, (_, i) => match(s, i, i !== 2));
    expect(milestoneBadgeTargets(s)).not.toContainEqual({
      playerId: 'p01',
      badgeKey: 'unbeaten_five',
    });
    s.fixtures[2].status = 'pending';
    s.fixtures[5].status = 'pending';
    s.fixtures.push(structuredClone(s.fixtures[0]));
    expect(milestoneBadgeTargets(s)).toEqual([]);
    s.fixtures[2].status = 'confirmed';
    s.fixtures[2].score = { home: 2, away: 2 };
    expect(milestoneBadgeTargets(s)).toEqual([]);
    s.seasons[0].status = 'draft';
    expect(milestoneBadgeTargets(s)).toEqual([]);
  });
  it('counts 100 confirmed frames including casual doubles for each partner, without duplicate games', () => {
    const s = league();
    s.fixtures = [match(s, 0)];
    s.casualResults = Array.from({ length: 25 }, (_, i) => ({
      id: `casual-${i}`,
      homePlayerIds: ['p01', 'p02'],
      awayPlayerIds: ['p03', 'p04'],
      playedOn: '2026-11-01',
      bestOf: 7,
      status: 'confirmed',
      score: { home: 4, away: 0 },
      history: [],
    }));
    s.casualResults[0].score = { home: 2, away: 4 }; // p01: 98 casual + 2 league; p02: 98 casual.
    s.casualResults.push(structuredClone(s.casualResults[1]));
    expect(milestoneBadgeTargets(s).filter((t) => t.badgeKey === 'century_club')).toEqual([
      { playerId: 'p01', badgeKey: 'century_club' },
    ]);
    s.fixtures[0].status = 'pending';
    expect(milestoneBadgeTargets(s).filter((t) => t.badgeKey === 'century_club')).toEqual([]);
    s.fixtures[0].status = 'confirmed';
    s.casualResults[1].status = 'cancelled';
    s.casualResults.pop();
    expect(milestoneBadgeTargets(s).filter((t) => t.badgeKey === 'century_club')).toEqual([]);
  });
  it('uses the title holder at submission time, excludes matches before the title, and handles changed champions', () => {
    const s = league();
    const previous = {
      ...structuredClone(s.seasons[0]),
      id: 'previous',
      status: 'complete' as const,
      championId: 'entry-p02',
    };
    s.seasons.push(previous);
    const final: Fixture = {
      ...match(s, 0),
      id: 'final',
      seasonId: previous.id,
      stage: 'final' as const,
      bestOf: 7,
      score: { home: 0, away: 4 },
      history: [
        {
          id: 'final-submit',
          action: 'submitted' as const,
          actorId: 'p01',
          at: '2026-10-01T09:00:00Z',
        },
        {
          id: 'final-confirm',
          action: 'approved' as const,
          actorId: 'p02',
          at: '2026-10-01T10:00:00Z',
        },
      ],
    };
    const win = match(s, 0);
    s.fixtures = [final, win];
    expect(milestoneBadgeTargets(s)).toContainEqual({ playerId: 'p01', badgeKey: 'giant_killer' });
    win.history[0].at = '2026-10-01T09:30:00Z';
    expect(milestoneBadgeTargets(s)).not.toContainEqual({
      playerId: 'p01',
      badgeKey: 'giant_killer',
    });
    win.history[0].at = '2026-11-01T09:30:00Z';
    previous.championId = 'entry-p01';
    final.score = { home: 4, away: 0 };
    expect(milestoneBadgeTargets(s)).not.toContainEqual({
      playerId: 'p01',
      badgeKey: 'giant_killer',
    });
    final.status = 'pending';
    expect(milestoneBadgeTargets(s)).toEqual([]);
  });
  it('preserves administrator revocations and prevents duplicate career grants', () => {
    let s = league();
    s.fixtures = Array.from({ length: 5 }, (_, i) => match(s, i));
    synchronizeBadges(s);
    const a = s.badgeAwards!.find((a) => a.badgeKey === 'unbeaten_five')!;
    s = executeCommand(s, { type: 'revokeBadge', id: a.id, reason: 'Administrator decision' });
    synchronizeBadges(s);
    expect(keys(s)).not.toContain('unbeaten_five');
    s = executeCommand(s, { type: 'grantBadge', playerId: 'p01', badgeKey: 'unbeaten_five' });
    expect(() =>
      executeCommand(s, { type: 'grantBadge', playerId: 'p01', badgeKey: 'unbeaten_five' }),
    ).toThrow('one-time');
    const manual = s.badgeAwards!.find((a) => a.source === 'manual')!;
    s = executeCommand(s, { type: 'revokeBadge', id: manual.id, reason: 'Manual award removed' });
    synchronizeBadges(s);
    expect(keys(s)).not.toContain('unbeaten_five');
  });
  it('gates extended awards until the migration is available', () => {
    const s = league();
    s.fixtures = Array.from({ length: 5 }, (_, i) => match(s, i));
    s.extendedBadgesEnabled = false;
    expect(milestoneBadgeTargets(s)).toEqual([]);
    expect(() =>
      executeCommand(s, { type: 'grantBadge', playerId: 'p01', badgeKey: 'century_club' }),
    ).toThrow('migration');
  });
  it('Break Master permits a losing-frame recipient, but still needs opposing and score confirmation', () => {
    let s = league();
    const f = match(s, 0, false);
    f.status = 'scheduled';
    f.score = undefined;
    f.history = [];
    s.fixtures = [f];
    s = executeCommand(s, {
      type: 'submit',
      fixtureId: f.id,
      score: { home: 0, away: 2 },
      badgeClaims: [{ badgeKey: 'break_master', playerId: 'p01' }],
    });
    const award = s.badgeAwards![0];
    expect(award.status).toBe('pending');
    expect(() => executeCommand(s, { type: 'reviewBadge', id: award.id, approve: true })).toThrow(
      'opposing',
    );
    s.currentUserId = 'p02';
    s = executeCommand(s, { type: 'reviewBadge', id: award.id, approve: true });
    expect(keys(s)).not.toContain('break_master');
    s = executeCommand(s, { type: 'review', fixtureId: f.id, approve: true, reason: '' });
    expect(keys(s)).toContain('break_master');
    s.currentUserId = 'p01';
    s = executeCommand(s, {
      type: 'correct',
      fixtureId: f.id,
      score: { home: 0, away: 1 },
      reason: 'Single frame only',
    });
    expect(keys(s)).not.toContain('break_master');
  });
});
