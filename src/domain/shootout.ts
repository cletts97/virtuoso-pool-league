import type { LeagueState, ShootoutStanding } from './types';
import { invariant } from './rules';

export const SHOOTOUT_FOUL_CS = 500;
export const SHOOTOUT_MAX_CS = 360000;
export const SHOOTOUT_RULES_URL = 'https://aebf.asn.au/6-red-rules-and-guide/';
export function parseShootoutSeconds(value: string): number {
  invariant(
    /^\d{1,4}(?:\.\d{1,2})?$/.test(value.trim()),
    'Enter seconds with no more than two decimal places, for example 45.71.',
  );
  const cs = Math.round(Number(value) * 100);
  invariant(cs >= 1 && cs <= SHOOTOUT_MAX_CS, 'Enter a time between 0.01 and 3600.00 seconds.');
  return cs;
}
export function shootoutTime(cs: number): string {
  return (cs / 100).toFixed(2) + 's';
}
export function validShootoutTime(elapsedCs: number, fouls: number) {
  return (
    Number.isSafeInteger(elapsedCs) &&
    elapsedCs >= 1 &&
    elapsedCs <= SHOOTOUT_MAX_CS &&
    Number.isSafeInteger(fouls) &&
    fouls >= 0 &&
    fouls <= 100
  );
}
/** One personal best per player; equal adjusted times share a competition rank. */
export function shootoutStandings(state: LeagueState): ShootoutStanding[] {
  if (state.shootoutLeaderboard) return state.shootoutLeaderboard;
  const best = new Map<string, ShootoutStanding>();
  for (const a of state.shootoutAttempts ?? []) {
    if (a.status !== 'recorded' || !validShootoutTime(a.elapsedCs, a.fouls)) continue;
    const row = {
      attemptId: a.id,
      playerId: a.playerId,
      elapsedCs: a.elapsedCs,
      fouls: a.fouls,
      totalCs: a.elapsedCs + a.fouls * SHOOTOUT_FOUL_CS,
      playedOn: a.playedOn,
      createdAt: a.createdAt,
      position: 0,
    };
    const old = best.get(a.playerId);
    if (
      !old ||
      row.totalCs < old.totalCs ||
      (row.totalCs === old.totalCs &&
        (row.createdAt < old.createdAt ||
          (row.createdAt === old.createdAt && row.attemptId < old.attemptId)))
    )
      best.set(a.playerId, row);
  }
  const rows = [...best.values()].sort(
    (a, b) =>
      a.totalCs - b.totalCs ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.playerId.localeCompare(b.playerId),
  );
  let rank = 0;
  return rows.map((row, index) => {
    if (!index || row.totalCs !== rows[index - 1].totalCs) rank = index + 1;
    return { ...row, position: rank };
  });
}
