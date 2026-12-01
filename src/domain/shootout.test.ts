import { describe, expect, it } from 'vitest';
import { createSeed } from '../data/seed';
import { executeCommand } from '../data/commands';
import { publicSnapshot } from '../data/publicSnapshot';
import { displaySnapshot } from '../data/display';
import { earnedBadges } from './badges';
import { parseShootoutSeconds, shootoutStandings, shootoutTime } from './shootout';

const submit = (state: ReturnType<typeof createSeed>, id: string, elapsedCs: number, fouls = 0) =>
  executeCommand(state, { type: 'submitShootout', id, elapsedCs, fouls, playedOn: '2026-10-20' });
describe('six-red shootout', () => {
  it('stores hundredths exactly and rejects incomplete, non-finite or over-precise times', () => {
    expect(parseShootoutSeconds('45.71')).toBe(4571);
    expect(shootoutTime(4571)).toBe('45.71s');
    expect(shootoutTime(4500)).toBe('45.00s');
    for (const input of ['0', '-1', '45.711', '1e2', 'NaN', 'Infinity', '3600.01', ''])
      expect(() => parseShootoutSeconds(input)).toThrow();
  });
  it('ranks personal bests including five-second penalties, and shares exact ties', () => {
    let state = submit(createSeed(), 'a', 4071, 1);
    state = submit(state, 'slower', 5000);
    state.currentUserId = 'p02';
    state = submit(state, 'b', 4571);
    state.currentUserId = 'p03';
    state = submit(state, 'c', 4572);
    expect(shootoutStandings(state).map((r) => [r.attemptId, r.totalCs, r.position])).toEqual([
      ['a', 4571, 1],
      ['b', 4571, 1],
      ['c', 4572, 3],
    ]);
    expect(
      earnedBadges(state)
        .filter((a) => a.badgeKey === 'shootout_leader')
        .map((a) => a.playerId)
        .sort(),
    ).toEqual(['p01', 'p02']);
    state = submit(state, 'faster', 4570);
    expect(
      earnedBadges(state)
        .filter((a) => a.badgeKey === 'shootout_leader')
        .map((a) => a.playerId),
    ).toEqual(['p03']);
    state = executeCommand(state, {
      type: 'voidShootout',
      id: 'faster',
      reason: 'Stopwatch mistake',
    });
    expect(
      earnedBadges(state)
        .filter((a) => a.badgeKey === 'shootout_leader')
        .map((a) => a.playerId)
        .sort(),
    ).toEqual(['p01', 'p02']);
    expect(state.shootoutAttempts!.find((a) => a.id === 'faster')!.history.at(-1)?.reason).toBe(
      'Stopwatch mistake',
    );
  });
  it('requires an active identity, prevents changing another player’s attempt, and validates inputs', () => {
    const state = submit(createSeed(), 'a', 4571);
    expect(() => submit(state, 'a', 4500)).toThrow('already');
    for (const [elapsedCs, fouls] of [
      [0, 0],
      [1.1, 0],
      [4571, -1],
      [4571, 1.5],
      [4571, 101],
    ])
      expect(() => submit(state, 'bad', elapsedCs, fouls)).toThrow('valid time');
    expect(() =>
      executeCommand(state, {
        type: 'submitShootout',
        id: 'future',
        elapsedCs: 4500,
        fouls: 0,
        playedOn: '2099-01-01',
      }),
    ).toThrow('future');
    state.currentUserId = 'p02';
    expect(() =>
      executeCommand(state, { type: 'voidShootout', id: 'a', reason: 'Not mine' }),
    ).toThrow('Only');
    state.currentUserId = 'p01';
    expect(() => executeCommand(state, { type: 'voidShootout', id: 'a', reason: 'x' })).toThrow(
      'reason',
    );
    state.players[0].active = false;
    expect(() => submit(state, 'inactive', 4000)).toThrow('active');
    state.players[0].active = true;
    state.readOnly = true;
    expect(() => submit(state, 'public', 4000)).toThrow();
    state.readOnly = false;
    state.shootoutEnabled = false;
    expect(() => submit(state, 'disabled', 4000)).toThrow('not available');
  });
  it('publishes only personal bests and current leader badges without private attempt history', () => {
    let state = submit(createSeed(), 'best', 4571);
    state = submit(state, 'slower', 5000);
    state = executeCommand(state, {
      type: 'voidShootout',
      id: 'slower',
      reason: 'PRIVATE_VOID_REASON',
    });
    const snapshot = publicSnapshot(state);
    expect(snapshot.shootoutAttempts).toBeUndefined();
    expect(snapshot.shootoutLeaderboard).toHaveLength(1);
    expect(snapshot.shootoutLeaderboard![0].totalCs).toBe(4571);
    expect(JSON.stringify(snapshot)).not.toContain('PRIVATE_VOID_REASON');
    expect(displaySnapshot(snapshot).shootout?.rows).toEqual([
      { playerId: 'p01', name: state.players[0].name, totalCs: 4571, position: 1 },
    ]);
    expect(earnedBadges(snapshot).filter((a) => a.badgeKey === 'shootout_leader')).toHaveLength(1);
    expect(() =>
      executeCommand(state, { type: 'grantBadge', playerId: 'p02', badgeKey: 'shootout_leader' }),
    ).toThrow('automatically');
  });
});
