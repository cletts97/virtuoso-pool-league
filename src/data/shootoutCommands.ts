import type { LeagueState, ShootoutAttempt } from '../domain/types';
import { invariant, validateDate } from '../domain/rules';
import { londonDate } from '../domain/bookings';
import { validShootoutTime } from '../domain/shootout';

export type ShootoutCommand =
  | {
      type: 'submitShootout';
      id: string;
      partnerId?: string;
      elapsedCs: number;
      fouls: number;
      playedOn: string;
    }
  | { type: 'voidShootout'; id: string; reason: string };
export function executeShootoutCommand(source: LeagueState, command: ShootoutCommand): LeagueState {
  const state = structuredClone(source);
  const actor = state.players.find((p) => p.id === state.currentUserId);
  invariant(!state.readOnly && actor?.active, 'Sign in with an active account to record a time.');
  invariant(state.shootoutEnabled !== false, '6 Red Shootout is not available yet.');
  const attempts = (state.shootoutAttempts ??= []);
  const at = new Date().toISOString();
  if (command.type === 'submitShootout') {
    if (command.partnerId !== undefined) {
      invariant(state.shootoutDoublesEnabled !== false, 'Doubles shootout is not available yet.');
      invariant(command.partnerId !== actor.id, 'Choose a different player as your partner.');
      invariant(
        state.players.some((p) => p.id === command.partnerId && p.active && !p.deleted),
        'Choose an active player as your partner.',
      );
    }
    invariant(
      !attempts.some((a) => a.id === command.id),
      'This attempt has already been recorded.',
    );
    invariant(
      validShootoutTime(command.elapsedCs, command.fouls),
      'Enter a valid time and a whole-number foul count.',
    );
    validateDate(command.playedOn);
    invariant(command.playedOn <= londonDate(), 'The attempt date cannot be in the future.');
    attempts.unshift({
      id: command.id,
      playerId: actor.id,
      ...(command.partnerId ? { partnerId: command.partnerId } : {}),
      elapsedCs: command.elapsedCs,
      fouls: command.fouls,
      playedOn: command.playedOn,
      createdAt: at,
      status: 'recorded',
      history: [{ action: 'submitted', actorId: actor.id, at }],
    });
  } else {
    const attempt = attempts.find((a) => a.id === command.id);
    invariant(attempt?.status === 'recorded', 'This attempt is no longer on the leaderboard.');
    invariant(
      actor.role === 'admin' || attempt.playerId === actor.id || attempt.partnerId === actor.id,
      'Only the players or an administrator can remove this attempt.',
    );
    invariant(
      command.reason.trim().length >= 3 && command.reason.trim().length <= 300,
      'Enter a reason (3–300 characters).',
    );
    attempt.status = 'void';
    const event: ShootoutAttempt['history'][number] = {
      action: 'void',
      actorId: actor.id,
      at,
      reason: command.reason.trim(),
    };
    attempt.history.push(event);
  }
  // Read projections must be recalculated after the source attempts change.
  delete state.shootoutLeaderboard;
  delete state.publicBadges;
  return state;
}
