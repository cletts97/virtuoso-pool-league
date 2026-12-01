import type { BadgeKey, LeagueState } from './types';
import { playedDate, validFixtureScore, winner } from './rules';
import { playerLeagueFixtures } from './playerStats';
import { validCasualScore } from './casual';

export const MILESTONE_BADGES: readonly BadgeKey[] = [
  'century_club',
  'unbeaten_five',
  'giant_killer',
];
export const EXTENDED_BADGES: readonly BadgeKey[] = ['break_master', ...MILESTONE_BADGES];

/** Historical achievements, not current streaks. Recompute after corrections,
 * using original submission order so delayed approvals cannot reorder a run.
 */
export function milestoneBadgeTargets(state: LeagueState) {
  const targets: { playerId: string; badgeKey: BadgeKey; seasonId?: string }[] = [];
  if (state.extendedBadgesEnabled === false) return targets;
  const eras = state.seasons
    .filter((s) => s.status === 'complete' && s.format === 'singles')
    .flatMap((s) => {
      const final = state.fixtures.find((f) => f.seasonId === s.id && f.stage === 'final');
      if (!final?.score || !validFixtureScore(final, final.score) || winner(final) !== s.championId)
        return [];
      const champion = state.participants.find((p) => p.id === s.championId);
      if (champion?.kind !== 'individual' || champion.playerIds.length !== 1) return [];
      const at =
        final.history.find((h) => ['approved', 'auto_approved', 'corrected'].includes(h.action))
          ?.at ?? playedDate(final);
      return [
        { playerId: champion.playerIds[0], at: Date.parse(at), start: s.startDate, id: s.id },
      ];
    })
    .sort((a, b) => b.at - a.at || b.start.localeCompare(a.start) || a.id.localeCompare(b.id));
  const frames = new Map<string, number>();
  const seenCasual = new Set<string>();
  for (const r of state.casualResults ?? []) {
    if (seenCasual.has(r.id) || r.status !== 'confirmed' || !validCasualScore(r.score, r.bestOf))
      continue;
    if (
      ![1, 2].includes(r.homePlayerIds.length) ||
      r.homePlayerIds.length !== r.awayPlayerIds.length ||
      new Set([...r.homePlayerIds, ...r.awayPlayerIds]).size !== r.homePlayerIds.length * 2
    )
      continue;
    seenCasual.add(r.id);
    for (const id of r.homePlayerIds) frames.set(id, (frames.get(id) ?? 0) + r.score.home);
    for (const id of r.awayPlayerIds) frames.set(id, (frames.get(id) ?? 0) + r.score.away);
  }
  for (const player of state.players) {
    const matches = playerLeagueFixtures(state, player.id)
      .filter(
        (f) =>
          f.status === 'confirmed' &&
          f.score &&
          validFixtureScore(f, f.score) &&
          [f.homeId, f.awayId].every((id) =>
            state.participants.some(
              (p) => p.id === id && p.kind === 'individual' && p.playerIds.length === 1,
            ),
          ),
      )
      .sort(
        (a, b) => Date.parse(playedDate(a)) - Date.parse(playedDate(b)) || a.id.localeCompare(b.id),
      );
    let consecutive = 0,
      best = 0,
      total = frames.get(player.id) ?? 0,
      giant = false;
    for (const f of matches) {
      const home = state.participants.find((p) => p.id === f.homeId)!;
      const away = state.participants.find((p) => p.id === f.awayId)!;
      const isHome = home.playerIds.includes(player.id);
      const won = winner(f) === (isHome ? f.homeId : f.awayId);
      consecutive = won ? consecutive + 1 : 0;
      best = Math.max(best, consecutive);
      total += isHome ? f.score!.home : f.score!.away;
      const champion = eras.find((e) => e.at < Date.parse(playedDate(f)));
      if (won && champion && (isHome ? away : home).playerIds.includes(champion.playerId))
        giant = true;
    }
    if (total >= 100) targets.push({ playerId: player.id, badgeKey: 'century_club' });
    if (best >= 5) targets.push({ playerId: player.id, badgeKey: 'unbeaten_five' });
    if (giant) targets.push({ playerId: player.id, badgeKey: 'giant_killer' });
  }
  return targets;
}
