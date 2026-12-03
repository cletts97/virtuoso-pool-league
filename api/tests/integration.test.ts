import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { createClient, type User } from '@supabase/supabase-js';
import { createPool } from '../src/database';
import { readConfig } from '../src/config';
import { LeagueService } from '../src/service';
import { createHandler } from '../src/http';
import type { ApiCommand } from '../src/validation';
import { availableSlots, londonDate, londonToUtc } from '../../src/domain/bookings';
import { mondayOfWeek } from '../src/scheduledEmails';
import { addDays, standings } from '../../src/domain/rules';
import { ResultEmailQueue } from '../src/resultEmails';
import type { EmailMessage } from '../src/email';
import { planRebalancedEnrollment } from '../../src/domain/rebalancedEnrollment';
import { weekStart } from '../../src/domain/rules';
import { StateCache, stateFingerprint } from '../src/stateCache';
import { readState } from '../src/state';
import { displaySnapshot } from '../../src/data/display';
import { publicSnapshot } from '../../src/data/publicSnapshot';
import type { PoolClient } from 'pg';
import { milestoneBadgeTargets, MILESTONE_BADGES } from '../../src/domain/milestoneBadges';
import { earnedBadges } from '../../src/domain/badges';

describe.skipIf(process.env.RUN_DB_TESTS !== 'true')(
  'disposable LOCAL Supabase integration',
  () => {
    const config = readConfig({
      DATABASE_URL: 'postgresql://localhost/postgres',
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_SECRET_KEY: 'not-configured',
      APP_URL: 'http://127.0.0.1:5173',
      ...process.env,
    });
    if (!['127.0.0.1', 'localhost'].includes(new URL(config.databaseUrl).hostname))
      throw new Error('Integration tests refuse non-local databases.');
    const pool = createPool(config),
      auth = createClient(config.supabaseUrl, config.supabaseKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    const service = new LeagueService(pool, auth, config.emailDomains),
      handler = createHandler(service, auth, config);
    const users: User[] = [],
      tokens: string[] = [],
      profiles: string[] = [];
    let seasonId = '';
    const prefix = `Integration ${Date.now()}`;
    async function command(cmd: ApiCommand, actor = users[0]) {
      const state = await service.load(actor);
      return service.execute(actor, cmd, state.revision!);
    }
    beforeAll(async () => {
      for (let i = 0; i < 5; i++) {
        const email = `vpl-test-${Date.now()}-${i}@virtuoso.tech`,
          password = `Test-only-${crypto.randomUUID()}`;
        const result = await auth.auth.admin.generateLink({
          type: 'invite',
          email,
          options: { data: { name: `${prefix} ${i}`, role: 'admin' } },
        });
        if (result.error) throw result.error;
        users.push(result.data.user!);
        const login = createClient(config.supabaseUrl, process.env.SUPABASE_PUBLIC_KEY!, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const accepted = await login.auth.verifyOtp({
          token_hash: result.data.properties.hashed_token,
          type: 'invite',
        });
        if (accepted.error) throw accepted.error;
        const setup = await login.auth.updateUser({ password });
        if (setup.error) throw setup.error;
        const signed = await login.auth.signInWithPassword({ email, password });
        if (signed.error) throw signed.error;
        tokens.push(signed.data.session!.access_token);
        profiles.push((await service.me(result.data.user!)).id);
      }
      await pool.query("UPDATE public.profiles SET role='admin' WHERE id=$1", [profiles[0]]);
    }, 60000);
    it('persists shootout personal bests, shares the leader badge and caches only public bests', async () => {
      const first = crypto.randomUUID(),
        slow = crypto.randomUUID(),
        tied = crypto.randomUUID();
      const key = async () => {
        const c = await pool.connect();
        try {
          return await stateFingerprint(c, true);
        } finally {
          c.release();
        }
      };
      let state = await command(
        { type: 'submitShootout', id: first, elapsedCs: 4071, fouls: 1, playedOn: londonDate() },
        users[1],
      );
      expect(state.shootoutAttempts!.find((a) => a.id === first)!.playerId).toBe(profiles[1]);
      const firstKey = await key();
      await service.publicState();
      await command(
        { type: 'submitShootout', id: slow, elapsedCs: 5000, fouls: 0, playedOn: londonDate() },
        users[1],
      );
      expect(await key()).toBe(firstKey);
      await command(
        { type: 'submitShootout', id: tied, elapsedCs: 4571, fouls: 0, playedOn: londonDate() },
        users[2],
      );
      expect(await key()).not.toBe(firstKey);
      const published = await service.publicState();
      expect(published.shootoutAttempts).toBeUndefined();
      expect(
        published
          .shootoutLeaderboard!.filter((r) => [profiles[1], profiles[2]].includes(r.playerId))
          .map((r) => r.position),
      ).toEqual([1, 1]);
      expect(
        earnedBadges(published)
          .filter((a) => a.badgeKey === 'shootout_leader')
          .map((a) => a.playerId)
          .sort(),
      ).toEqual([profiles[1], profiles[2]].sort());
      const unrelated = await service.load(users[3]);
      expect(unrelated.shootoutAttempts).toEqual([]);
      expect(
        unrelated.shootoutLeaderboard!.filter((r) =>
          [profiles[1], profiles[2]].includes(r.playerId),
        ),
      ).toHaveLength(2);
      await expect(
        command(
          { type: 'voidShootout', id: first, reason: 'Cannot remove another player' },
          users[2],
        ),
      ).rejects.toThrow('Only');
      await command(
        { type: 'voidShootout', id: first, reason: 'PRIVATE_STOPWATCH_ERROR' },
        users[1],
      );
      state = await service.load(users[0]);
      expect(state.shootoutAttempts!.find((a) => a.id === first)!.history.at(-1)?.reason).toBe(
        'PRIVATE_STOPWATCH_ERROR',
      );
      expect(state.shootoutLeaderboard!.find((r) => r.playerId === profiles[1])!.totalCs).toBe(
        5000,
      );
      expect(
        earnedBadges(await service.publicState())
          .filter((a) => a.badgeKey === 'shootout_leader')
          .map((a) => a.playerId),
      ).toEqual([profiles[2]]);
      expect(JSON.stringify(await service.display())).not.toContain('PRIVATE_STOPWATCH_ERROR');
      const privileges = (
        await pool.query(
          "SELECT has_table_privilege('anon','public.shootout_attempts','SELECT') AS anonymous, has_table_privilege('authenticated','public.shootout_attempts','INSERT') AS member, has_table_privilege('service_role','public.shootout_attempts','INSERT') AS server",
        )
      ).rows[0];
      expect(privileges).toEqual({ anonymous: false, member: false, server: true });
      // Preserve local audit rows but release the global leaderboard for repeated test runs.
      await command({ type: 'voidShootout', id: slow, reason: 'Local test cleanup' });
      await command({ type: 'voidShootout', id: tied, reason: 'Local test cleanup' });
    });
    it('persists unordered shootout pairs, protects shared history and awards both partners', async () => {
      const first = crypto.randomUUID(),
        slower = crypto.randomUUID();
      const submitPair = (id: string, partnerId: string, elapsedCs: number, actor: User) =>
        command(
          { type: 'submitShootout', id, partnerId, elapsedCs, fouls: 0, playedOn: londonDate() },
          actor,
        );
      const key = async () => {
        const client = await pool.connect();
        try {
          return await stateFingerprint(client, true);
        } finally {
          client.release();
        }
      };
      await submitPair(first, profiles[2], 3900, users[1]);
      const fingerprint = await key();
      await submitPair(slower, profiles[1], 4000, users[2]);
      expect(await key()).toBe(fingerprint);
      const published = await service.publicState();
      const pairs = published.shootoutLeaderboard!.filter(
        (r) => r.partnerId && [profiles[1], profiles[2]].includes(r.playerId),
      );
      expect(pairs).toHaveLength(1);
      expect(pairs[0].totalCs).toBe(3900);
      expect(
        earnedBadges(published)
          .filter((a) => a.badgeKey === 'shootout_leader')
          .map((a) => a.playerId)
          .sort(),
      ).toEqual([profiles[1], profiles[2]].sort());
      expect((await service.load(users[2])).shootoutAttempts?.some((a) => a.id === first)).toBe(
        true,
      );
      expect((await service.load(users[3])).shootoutAttempts?.some((a) => a.id === first)).toBe(
        false,
      );
      await expect(
        command({ type: 'voidShootout', id: first, reason: 'Unrelated player' }, users[3]),
      ).rejects.toThrow('Only');
      await command(
        { type: 'voidShootout', id: first, reason: 'PRIVATE_PARTNER_CORRECTION' },
        users[2],
      );
      expect(await key()).not.toBe(fingerprint);
      const updated = await service.publicState();
      expect(updated.shootoutLeaderboard!.find((r) => r.attemptId === slower)?.totalCs).toBe(4000);
      expect(JSON.stringify(updated)).not.toContain('PRIVATE_PARTNER_CORRECTION');
      await expect(
        pool.query(
          'INSERT INTO public.shootout_attempts (player_id,partner_id,elapsed_cs,fouls,played_on,history) VALUES ($1,$1,3900,0,CURRENT_DATE,$2::jsonb)',
          [
            profiles[1],
            JSON.stringify([
              { action: 'submitted', actorId: profiles[1], at: new Date().toISOString() },
            ]),
          ],
        ),
      ).rejects.toThrow('shootout_distinct_players');
      await command(
        { type: 'voidShootout', id: slower, reason: 'Local doubles test cleanup' },
        users[1],
      );
    });
    it('persists badge achievements, enforces review permissions and invalidates the public cache', async () => {
      let state = await command({
        type: 'createSeason',
        name: prefix + ' badges',
        startDate: londonDate(),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const season = state.selectedSeasonId;
      state = await command({ type: 'generate', seasonId: season });
      expect(state.badgesEnabled).toBe(true);
      const fixture = state.fixtures.find((f) => f.seasonId === season)!;
      const home = state.participants.find((p) => p.id === fixture.homeId)!.playerIds[0];
      const away = state.participants.find((p) => p.id === fixture.awayId)!.playerIds[0];
      const homeActor = users[profiles.indexOf(home)],
        awayActor = users[profiles.indexOf(away)];
      const publicKey = async () => {
        const client = await pool.connect();
        try {
          return await stateFingerprint(client, true);
        } finally {
          client.release();
        }
      };
      const beforePublic = await publicKey();
      // Warm the same service instance before creating a private claim.
      await service.publicState();
      state = await command(
        {
          type: 'submit',
          fixtureId: fixture.id,
          score: { home: 2, away: 0 },
          badgeClaims: [{ badgeKey: 'seven_ball', playerId: home }],
        },
        homeActor,
      );
      const award = state.badgeAwards!.find((a) => a.fixtureId === fixture.id)!;
      expect(award.status).toBe('pending');
      expect((await service.publicState()).publicBadges!.some((a) => a.id === award.id)).toBe(
        false,
      );
      expect((await service.load(users[4])).badgeAwards!.some((a) => a.id === award.id)).toBe(
        false,
      );
      await expect(
        command({ type: 'reviewBadge', id: award.id, approve: true }, homeActor),
      ).rejects.toThrow('opposing');
      const pendingPublicKey = await publicKey();
      state = await command({ type: 'reviewBadge', id: award.id, approve: true }, awayActor);
      expect(earnedBadges(state, home).some((a) => a.id === award.id)).toBe(false);
      expect(await publicKey()).toBe(pendingPublicKey);
      await command(
        { type: 'review', fixtureId: fixture.id, approve: true, reason: '' },
        awayActor,
      );
      const publicState = await service.publicState();
      expect(publicState.publicBadges!.find((a) => a.id === award.id)).not.toHaveProperty(
        'history',
      );
      expect(publicState.publicBadges!.some((a) => a.id === award.id)).toBe(true);
      const client = await pool.connect();
      try {
        const afterPublic = await stateFingerprint(client, true);
        expect(afterPublic).not.toBe(beforePublic);
        expect(await stateFingerprint(client, true)).toBe(afterPublic);
      } finally {
        client.release();
      }
      await command({ type: 'revokeBadge', id: award.id, reason: 'Local test revocation' });
      expect((await service.publicState()).publicBadges!.some((a) => a.id === award.id)).toBe(
        false,
      );
      await expect(
        command({ type: 'grantBadge', playerId: home, badgeKey: 'reverse_dish' }, users[4]),
      ).rejects.toThrow('Administrator');
      state = await command({
        type: 'grantBadge',
        playerId: home,
        badgeKey: 'reverse_dish',
        reason: 'Local test grant',
      });
      const grant = state.badgeAwards!.find(
        (a) => a.playerId === home && a.source === 'manual' && a.badgeKey === 'reverse_dish',
      )!;
      expect((await service.publicState()).publicBadges!.some((a) => a.id === grant.id)).toBe(true);
      const audit = await pool.query('SELECT history FROM public.badge_awards WHERE id=$1', [
        award.id,
      ]);
      expect(audit.rows[0].history.map((h: { action: string }) => h.action)).toEqual([
        'claimed',
        'confirmed',
        'revoked',
      ]);
      const access = await pool.query(
        "SELECT has_table_privilege('anon','public.badge_awards','SELECT') AS anonymous, has_table_privilege('authenticated','public.badge_awards','UPDATE') AS member, has_table_privilege('service_role','public.badge_awards','INSERT') AS server",
      );
      expect(access.rows[0]).toEqual({ anonymous: false, member: false, server: true });
    });
    it('caches unchanged reads, preserves public parity and invalidates across database writes', async () => {
      const cache = new StateCache();
      async function read<T>(fn: (client: PoolClient) => Promise<T>) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
          await client.query('SET LOCAL ROLE service_role');
          const result = await fn(client);
          await client.query('ROLLBACK');
          return result;
        } finally {
          client.release();
        }
      }
      const now = new Date();
      const state = await command({
        type: 'createSeason',
        name: prefix + ' cached',
        startDate: londonDate(now),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const id = state.selectedSeasonId;
      await command({ type: 'generate', seasonId: id });
      const baseline = await read((client) => readState(client));
      const first = await read((client) => cache.read(client, true, now));
      expect(displaySnapshot(first, now)).toEqual(displaySnapshot(baseline, now));
      expect(publicSnapshot(first, now)).toEqual(publicSnapshot(baseline, now));
      expect(first.notifications).toEqual([]);
      expect(first.availability).toEqual([]);
      expect(first.joinRequests).toEqual([]);
      expect(first.fixtures.every((f) => !f.note && !f.submittedBy && f.history.length <= 2)).toBe(
        true,
      );
      expect(
        (first.casualResults ?? []).every((r) =>
          r.history.every((h) => h.actorId === null && !h.reason),
        ),
      ).toBe(true);
      await read(async (client) => {
        const query = vi.spyOn(client, 'query');
        try {
          expect(await cache.read(client, true, now)).toBe(first);
          expect(query).toHaveBeenCalledTimes(2);
        } finally {
          query.mockRestore();
        }
      });
      // A different service instance/SQL maintenance must invalidate this process.
      const f = baseline.fixtures.find((f) => f.seasonId === id)!;
      const homeId = baseline.participants.find((p) => p.id === f.homeId)!.playerIds[0];
      await command(
        { type: 'submit', fixtureId: f.id, score: { home: 1, away: 0 } },
        users[profiles.indexOf(homeId)],
      );
      let changed = await read((client) => cache.read(client, true, now));
      expect(changed).not.toBe(first);
      expect(changed.fixtures.find((row) => row.id === f.id)!.status).toBe('pending');
      const full = await read((client) => readState(client));
      expect(displaySnapshot(changed, now)).toEqual(displaySnapshot(full, now));
      expect(publicSnapshot(changed, now)).toEqual(publicSnapshot(full, now));
      const beforeNames = await read((client) => stateFingerprint(client, true));
      await pool.query('UPDATE public.participants SET name=name||$2 WHERE id=$1', [
        f.homeId,
        ' updated',
      ]);
      expect(await read((client) => stateFingerprint(client, true))).not.toBe(beforeNames);
      changed = await read((client) => cache.read(client, true, now));
      expect(changed.participants.find((p) => p.id === f.homeId)!.name).toContain(' updated');
      const privateBefore = await read((client) => cache.read(client));
      const notice = (
        await pool.query(
          `INSERT INTO public.notifications(user_id,season_id,kind,title,body) VALUES($1,$2,'notice','PRIVATE CACHE CHECK','Private body') RETURNING id`,
          [profiles[0], id],
        )
      ).rows[0].id;
      const privateAfter = await read((client) => cache.read(client));
      expect(privateAfter).not.toBe(privateBefore);
      expect(privateAfter.notifications.some((n) => n.id === notice)).toBe(true);
      // Recipient-specific filtering still happens afresh, never in the shared cache.
      const admin = await service.load(users[0]),
        other = await service.load(users[1]);
      expect(admin.notifications.some((n) => n.id === notice)).toBe(true);
      expect(other.notifications.some((n) => n.id === notice)).toBe(false);
      expect(await read((client) => cache.read(client, true, now))).toBe(changed);
      await pool.query('DELETE FROM public.notifications WHERE id=$1', [notice]);
      expect(
        (await read((client) => cache.read(client))).notifications.some((n) => n.id === notice),
      ).toBe(false);
      await pool.query('UPDATE public.profiles SET active=false WHERE id=$1', [profiles[1]]);
      try {
        await expect(service.load(users[1])).rejects.toThrow('inactive');
      } finally {
        await pool.query('UPDATE public.profiles SET active=true WHERE id=$1', [profiles[1]]);
      }
      const bookingState = await service.load(users[0]);
      const slot = Array.from({ length: 7 }, (_, offset) =>
        addDays(londonDate(now), offset + 1),
      ).flatMap((date) => availableSlots(bookingState, date, 15, now))[0];
      expect(slot).toBeDefined();
      const booked = await command({
        type: 'saveBooking',
        booking: {
          kind: 'casual',
          sport: 'table_tennis',
          startAt: slot,
          duration: 15,
          guestIds: [],
        },
      });
      const reservation = booked.bookings.find(
        (b) => b.startAt === slot && b.ownerId === profiles[0],
      )!;
      const atTable = new Date(Date.parse(slot) + 60_000);
      const withBooking = await read((client) => cache.read(client, true, atTable));
      expect(
        displaySnapshot(withBooking, atTable).bookings.find((b) => b.id === reservation.id)!.sport,
      ).toBe('table_tennis');
      // Child-row changes are detected even without a booking revision update.
      await pool.query(
        'INSERT INTO public.booking_guests(booking_id,profile_id,guest_order) VALUES($1,$2,0)',
        [reservation.id, profiles[4]],
      );
      const withGuest = await read((client) => cache.read(client, true, atTable));
      expect(withGuest).not.toBe(withBooking);
      expect(withGuest.bookings.find((b) => b.id === reservation.id)!.guestIds).toContain(
        profiles[4],
      );
      await command({ type: 'cancelBooking', id: reservation.id });
      expect(
        displaySnapshot(
          await read((client) => cache.read(client, true, atTable)),
          atTable,
        ).bookings.some((b) => b.id === reservation.id),
      ).toBe(false);
    }, 30000);
    it('atomically approves late enrollment and reschedules only unprotected future fixtures', async () => {
      let state = await command({
        type: 'createSeason',
        name: prefix + ' rebalance',
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const seasonId = state.selectedSeasonId;
      state = await command({ type: 'generate', seasonId });
      const monday = weekStart(londonDate(new Date()));
      const future = state.fixtures.filter(
        (f) => f.seasonId === seasonId && weekStart(f.dueDate) > monday,
      );
      const played = future[0];
      const home = state.participants.find((p) => p.id === played.homeId)!.playerIds[0];
      await command(
        { type: 'submit', fixtureId: played.id, score: { home: 2, away: 0 } },
        users[profiles.indexOf(home)],
      );
      await command({
        type: 'reschedule',
        fixtureId: future[1].id,
        dueDate: addDays(monday, 56),
        reason: 'Local future week adjustment',
      });
      await command({ type: 'requestSeasonJoin', seasonId }, users[4]);
      const before = await service.load(users[0]);
      const request = before.joinRequests!.find(
        (r) => r.seasonId === seasonId && r.playerId === profiles[4],
      )!;
      // Browser previews see JSON, while command execution reads database objects.
      const plan = planRebalancedEnrollment(JSON.parse(JSON.stringify(before)), seasonId, [
        request.id,
      ]);
      const accept = {
        type: 'acceptJoinRequestsAndRebalance' as const,
        seasonId,
        requestIds: [request.id],
        previewKey: plan.previewKey,
      };
      await expect(service.execute(users[1], accept, before.revision!)).rejects.toThrow(
        'Administrator',
      );
      const results = await Promise.allSettled([
        service.execute(users[0], accept, before.revision!),
        service.execute(users[0], accept, before.revision!),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const saved = await service.load(users[0]);
      const fixtures = saved.fixtures.filter((f) => f.seasonId === seasonId);
      expect(fixtures).toHaveLength(10);
      expect(saved.joinRequests!.find((r) => r.id === request.id)!.status).toBe('approved');
      for (const f of before.fixtures.filter(
        (f) => f.seasonId === seasonId && (weekStart(f.dueDate) <= monday || f.id === played.id),
      ))
        expect(fixtures.find((n) => n.id === f.id)).toEqual(f);
      expect(fixtures.find((f) => f.id === future[1].id)!.dueDate).not.toBe(addDays(monday, 56));
      expect(fixtures.find((f) => f.id === future[1].id)!.history.at(-1)).toMatchObject({
        action: 'rescheduled',
        actorId: profiles[0],
      });
      expect(fixtures.find((f) => f.id === future[1].id)!.history.at(-1)!.reason).toContain(
        'Late-entry schedule revision',
      );
      const movedRecipient = saved.participants.find((p) => p.id === future[1].homeId)!
        .playerIds[0];
      expect(
        (await service.load(users[profiles.indexOf(movedRecipient)])).notifications.some(
          (n) => n.fixtureId === future[1].id && n.title === 'League fixture week updated',
        ),
      ).toBe(true);
      expect(
        (await service.load(users[4])).notifications.some(
          (n) => n.joinRequestId === request.id && n.title === 'League join request accepted',
        ),
      ).toBe(true);
      const pairs = new Set(fixtures.map((f) => [f.homeId, f.awayId].sort().join('/')));
      expect(pairs.size).toBe(10);
    }, 30000);
    it('persists single-frame league results, approves/corrects them and rejects draws and short playoffs', async () => {
      let state = await command({
        type: 'createSeason',
        name: prefix + ' single frame',
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const id = state.selectedSeasonId;
      state = await command({ type: 'generate', seasonId: id });
      const fixture = state.fixtures.find((f) => f.seasonId === id)!;
      const home = state.participants.find((p) => p.id === fixture.homeId)!.playerIds[0];
      const away = state.participants.find((p) => p.id === fixture.awayId)!.playerIds[0];
      await expect(
        command(
          { type: 'submit', fixtureId: fixture.id, score: { home: 1, away: 1 } },
          users[profiles.indexOf(away)],
        ),
      ).rejects.toThrow();
      await command(
        { type: 'submit', fixtureId: fixture.id, score: { home: 0, away: 1 } },
        users[profiles.indexOf(away)],
      );
      await expect(
        command(
          { type: 'review', fixtureId: fixture.id, approve: true, reason: '' },
          users[profiles.indexOf(away)],
        ),
      ).rejects.toThrow();
      state = await command(
        { type: 'review', fixtureId: fixture.id, approve: true, reason: '' },
        users[profiles.indexOf(home)],
      );
      expect(
        standings(
          state.seasons.find((s) => s.id === id)!,
          state.fixtures,
        ).find((r) => r.participantId === fixture.awayId),
      ).toMatchObject({ won: 1, framesWon: 1, framesLost: 0 });
      const db = (
        await pool.query(
          'SELECT won,frames_won,frames_lost FROM public.regular_season_totals WHERE season_id=$1 AND participant_id=$2',
          [id, fixture.awayId],
        )
      ).rows[0];
      expect(db).toMatchObject({ won: 1, frames_won: 1, frames_lost: 0 });
      state = await command({
        type: 'correct',
        fixtureId: fixture.id,
        score: { home: 1, away: 0 },
        reason: 'Corrected winner',
      });
      expect(state.fixtures.find((f) => f.id === fixture.id)!.history).toHaveLength(3);
      await expect(
        pool.query('UPDATE public.fixtures SET home_score=1,away_score=1 WHERE id=$1', [
          fixture.id,
        ]),
      ).rejects.toMatchObject({ constraint: 'fixtures_valid_score' });
      // Complete the remaining regular fixtures using valid full scores to seed real playoffs.
      for (const f of state.fixtures.filter((f) => f.seasonId === id && f.status === 'scheduled')) {
        const h = state.participants.find((p) => p.id === f.homeId)!.playerIds[0];
        const a = state.participants.find((p) => p.id === f.awayId)!.playerIds[0];
        await command(
          { type: 'submit', fixtureId: f.id, score: { home: 2, away: 0 } },
          users[profiles.indexOf(h)],
        );
        state = await command(
          { type: 'review', fixtureId: f.id, approve: true, reason: '' },
          users[profiles.indexOf(a)],
        );
      }
      for (const semi of state.fixtures.filter(
        (f) => f.seasonId === id && f.stage === 'semifinal',
      )) {
        await expect(
          pool.query('UPDATE public.fixtures SET home_score=1,away_score=0 WHERE id=$1', [semi.id]),
        ).rejects.toMatchObject({ constraint: 'fixtures_valid_score' });
        const h = state.participants.find((p) => p.id === semi.homeId)!.playerIds[0];
        const a = state.participants.find((p) => p.id === semi.awayId)!.playerIds[0];
        await command(
          { type: 'submit', fixtureId: semi.id, score: { home: 3, away: 0 } },
          users[profiles.indexOf(h)],
        );
        await command(
          { type: 'review', fixtureId: semi.id, approve: true, reason: '' },
          users[profiles.indexOf(a)],
        );
      }
      state = await service.load(users[0]);
      const final = state.fixtures.find((f) => f.seasonId === id && f.stage === 'final')!;
      await expect(
        pool.query('UPDATE public.fixtures SET home_score=1,away_score=0 WHERE id=$1', [final.id]),
      ).rejects.toMatchObject({ constraint: 'fixtures_valid_score' });
    });
    it('runs scheduled newsletters, reminders and automatic confirmations idempotently', async () => {
      const sent: EmailMessage[] = [];
      const queue = new ResultEmailQueue(
        pool,
        auth,
        {
          send: async (m) => {
            sent.push(m);
          },
        },
        true,
        config.appUrl,
        config.emailDomains,
      );
      const scheduler = new LeagueService(pool, auth, config.emailDomains, queue, config.appUrl);
      const monday = mondayOfWeek(new Date());
      let state = await command({
        type: 'createSeason',
        name: `${prefix} scheduled`,
        startDate: monday,
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const season = state.selectedSeasonId;
      state = await command({ type: 'generate', seasonId: season });
      const weeklyAt = new Date(londonToUtc(monday, '07:00'));
      await Promise.all([
        scheduler.runAutomation('weekly', weeklyAt),
        scheduler.runAutomation('weekly', weeklyAt),
      ]);
      for (let attempt = 0; attempt < 5; attempt++) await queue.flush(20);
      const newsletters = await pool.query(
        "SELECT recipient_id,status,html FROM public.result_email_outbox WHERE purpose='newsletter' AND recipient_id=ANY($1::uuid[])",
        [profiles],
      );
      expect(newsletters.rows).toHaveLength(5);
      expect(
        newsletters.rows.every((r) => r.status === 'sent' && r.html.includes('Virtuoso')),
      ).toBe(true);
      expect(sent.filter((m) => m.subject.includes('Fixtures for week'))).toHaveLength(5);

      // Seed original past submissions, never edit immutable audit events.
      // Keep age thresholds on weekdays regardless of the day this test runs.
      const at = new Date(londonToUtc(addDays(monday, 2), '12:00')),
        old = new Date(at.getTime() - 49 * 3_600_000).toISOString();
      for (const f of state.fixtures.filter((f) => f.seasonId === season)) {
        const owner = state.participants.find((p) => p.id === f.homeId)!.playerIds[0];
        const row = await pool.query(
          "UPDATE public.fixtures SET status='pending',home_score=2,away_score=0,submitted_by=$2 WHERE id=$1 RETURNING revision",
          [f.id, owner],
        );
        await pool.query(
          "INSERT INTO public.result_events(fixture_id,fixture_revision,action,actor_id,home_score,away_score,occurred_at) VALUES($1,$2,'submitted',$3,2,0,$4)",
          [f.id, row.rows[0].revision, owner, old],
        );
      }
      const casualId = crypto.randomUUID(),
        disputedId = crypto.randomUUID();
      const submission = {
        id: crypto.randomUUID(),
        action: 'submitted',
        actorId: profiles[0],
        at: new Date(at.getTime() - 25 * 3_600_000).toISOString(),
        score: { home: 2, away: 1 },
      };
      const insertCasual = (id: string, status: string, history: unknown[]) =>
        pool.query(
          'INSERT INTO public.casual_results(id,home_player_id,home_partner_id,away_player_id,away_partner_id,played_on,best_of,home_score,away_score,status,submitted_by,history) VALUES($1,$2,$3,$4,$5,current_date,3,2,1,$6,$2,$7)',
          [id, profiles[0], profiles[1], profiles[2], profiles[3], status, JSON.stringify(history)],
        );
      await insertCasual(casualId, 'pending', [submission]);
      // The original review and the later reminder must coexist under the
      // original two-column unique constraint (backwards-compatible migration).
      await pool.query(
        "INSERT INTO public.result_email_outbox(event_id,recipient_id,match_kind,match_id,subject,body) VALUES($1,$2,'casual',$3,'Initial review','Review the score')",
        [submission.id, profiles[2], casualId],
      );
      await insertCasual(disputedId, 'disputed', [
        { ...submission, at: old },
        { ...submission, id: crypto.randomUUID(), action: 'disputed', actorId: profiles[2] },
      ]);
      await Promise.all([
        scheduler.runAutomation('results', at),
        scheduler.runAutomation('results', at),
      ]);
      state = await service.load(users[0]);
      const league = state.fixtures.filter((f) => f.seasonId === season && f.stage === 'regular');
      expect(
        league.every(
          (f) =>
            f.status === 'confirmed' &&
            f.history.at(-1)?.action === 'auto_approved' &&
            f.history.at(-1)?.actorId === null,
        ),
      ).toBe(true);
      expect(state.seasons.find((s) => s.id === season)!.qualifiers).toHaveLength(4);
      expect(
        state.fixtures.filter((f) => f.seasonId === season && f.stage === 'semifinal'),
      ).toHaveLength(2);
      const metadata = await pool.query(
        "SELECT confirmation_kind,confirmed_by FROM public.fixtures WHERE season_id=$1 AND stage='regular'",
        [season],
      );
      expect(
        metadata.rows.every((r) => r.confirmation_kind === 'automatic' && r.confirmed_by === null),
      ).toBe(true);
      const reminders = await pool.query(
        "SELECT recipient_id FROM public.result_email_outbox WHERE purpose='reminder' AND match_id=$1",
        [casualId],
      );
      expect(reminders.rows.map((r) => r.recipient_id).sort()).toEqual(
        [profiles[2], profiles[3]].sort(),
      );
      expect(state.casualResults!.find((r) => r.id === disputedId)!.status).toBe('disputed');
      expect(state.casualResults!.find((r) => r.id === casualId)!.status).toBe('pending');
      await scheduler.runAutomation('results', new Date(at.getTime() + 24 * 3_600_000));
      state = await service.load(users[0]);
      expect(state.casualResults!.find((r) => r.id === casualId)!.history.at(-1)).toMatchObject({
        action: 'auto_approved',
        actorId: null,
      });
      expect(state.casualResults!.find((r) => r.id === disputedId)!.status).toBe('disputed');
      const jobCounts = await pool.query(
        "SELECT count(*)::int AS n FROM public.result_email_outbox WHERE purpose='reminder' AND match_id=$1",
        [casualId],
      );
      expect(jobCounts.rows[0].n).toBe(2);
      const raceId = crypto.randomUUID();
      await insertCasual(raceId, 'pending', [{ ...submission, id: crypto.randomUUID(), at: old }]);
      const revision = (await service.load(users[2])).revision!;
      await Promise.allSettled([
        service.execute(
          users[2],
          { type: 'reviewCasual', id: raceId, approve: false, reason: 'Racing dispute' },
          revision,
        ),
        scheduler.runAutomation('results', at),
      ]);
      const raced = (await service.load(users[0])).casualResults!.find((r) => r.id === raceId)!;
      expect(raced.history).toHaveLength(2);
      expect(['disputed', 'auto_approved']).toContain(raced.history.at(-1)!.action);
      expect(raced.status).toBe(
        raced.history.at(-1)!.action === 'disputed' ? 'disputed' : 'confirmed',
      );
      const clientAccess = await pool.query(
        "SELECT has_table_privilege('authenticated','public.result_email_outbox','SELECT') AS allowed",
      );
      expect(clientAccess.rows[0].allowed).toBe(false);
    }, 60000);
    it('emails current administrators about new disputes and skips demoted or resolved recipients', async () => {
      const delivered: EmailMessage[] = [];
      let unavailable = true;
      const queue = new ResultEmailQueue(
        pool,
        auth,
        {
          send: async (m) => {
            if (unavailable) throw new Error('Fake outage');
            delivered.push(m);
          },
        },
        true,
        config.appUrl,
        config.emailDomains,
      );
      const enabled = new LeagueService(pool, auth, config.emailDomains, queue);
      await pool.query("UPDATE public.profiles SET role='admin' WHERE id=$1", [profiles[3]]);
      const id = crypto.randomUUID();
      await command(
        {
          type: 'submitCasual',
          result: {
            id,
            homePlayerIds: [profiles[1]],
            awayPlayerIds: [profiles[2]],
            playedOn: '2026-01-01',
            bestOf: 3,
            score: { home: 2, away: 1 },
          },
        },
        users[1],
      );
      let state = await service.load(users[2]);
      await enabled.execute(
        users[2],
        { type: 'reviewCasual', id, approve: false, reason: 'Private correction reason' },
        state.revision!,
      );
      expect(
        (
          await pool.query(
            'SELECT recipient_id FROM public.result_email_outbox WHERE match_id=$1 ORDER BY recipient_id',
            [id],
          )
        ).rows.map((r) => r.recipient_id),
      ).toEqual([profiles[0], profiles[3]].sort());
      await pool.query("UPDATE public.profiles SET role='colleague' WHERE id=$1", [profiles[3]]);
      await pool.query(
        'UPDATE public.result_email_outbox SET next_attempt_at=now() WHERE match_id=$1',
        [id],
      );
      unavailable = false;
      expect(await queue.flush()).toEqual({ sent: 1, failed: 0, skipped: 1 });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].subject).toContain('disputed');
      expect(delivered[0].text).not.toContain('Private correction reason');
      await queue.flush();
      expect(delivered).toHaveLength(1);

      state = await command({
        type: 'createSeason',
        name: `${prefix} disputed email`,
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const season = state.selectedSeasonId;
      state = await command({ type: 'generate', seasonId: season });
      const fixture = state.fixtures.find((f) => f.seasonId === season)!;
      const home = state.participants.find((p) => p.id === fixture.homeId)!.playerIds[0];
      const away = state.participants.find((p) => p.id === fixture.awayId)!.playerIds[0];
      await command(
        { type: 'submit', fixtureId: fixture.id, score: { home: 2, away: 0 } },
        users[profiles.indexOf(home)],
      );
      state = await service.load(users[profiles.indexOf(away)]);
      await enabled.execute(
        users[profiles.indexOf(away)],
        { type: 'review', fixtureId: fixture.id, approve: false, reason: 'Needs checking' },
        state.revision!,
      );
      expect(delivered).toHaveLength(2);
      expect(delivered[1].text).toContain('/fixtures/' + fixture.id);

      // A dispute resolved during a delivery outage must not later send a stale alert.
      unavailable = true;
      const secondId = crypto.randomUUID();
      await command(
        {
          type: 'submitCasual',
          result: {
            id: secondId,
            homePlayerIds: [profiles[1]],
            awayPlayerIds: [profiles[2]],
            playedOn: '2026-01-01',
            bestOf: 3,
            score: { home: 2, away: 0 },
          },
        },
        users[1],
      );
      state = await service.load(users[2]);
      await enabled.execute(
        users[2],
        { type: 'reviewCasual', id: secondId, approve: false, reason: 'Check it' },
        state.revision!,
      );
      await command({
        type: 'resolveCasual',
        id: secondId,
        score: { home: 2, away: 0 },
        reason: 'Confirmed with players',
      });
      await pool.query(
        'UPDATE public.result_email_outbox SET next_attempt_at=now() WHERE match_id=$1',
        [secondId],
      );
      unavailable = false;
      expect((await queue.flush()).skipped).toBe(1);
      expect(delivered).toHaveLength(2);
    });
    it('durably retries score emails without rolling back submissions or sending stale duplicates', async () => {
      const accepted: EmailMessage[] = [];
      let fail = true;
      const queue = new ResultEmailQueue(
        pool,
        auth,
        {
          send: async (message) => {
            if (fail) throw new Error('Fake provider outage');
            accepted.push(message);
          },
        },
        true,
        config.appUrl,
        config.emailDomains,
      );
      const enabledService = new LeagueService(pool, auth, config.emailDomains, queue);
      const resultId = crypto.randomUUID();
      const result = {
        id: resultId,
        homePlayerIds: [profiles[1], profiles[3]],
        awayPlayerIds: [profiles[2], profiles[4]],
        playedOn: '2026-01-01',
        bestOf: 3 as const,
        score: { home: 2, away: 1 },
      };
      let state = await service.load(users[1]);
      await enabledService.execute(users[1], { type: 'submitCasual', result }, state.revision!);
      expect(
        (await service.load(users[1])).casualResults!.find((r) => r.id === resultId)!.status,
      ).toBe('pending');
      expect((await queue.status()).pending).toBe(2);
      expect(await queue.status()).toMatchObject({ due: 0, retrying: 2, sending: 0 });
      expect((await queue.status()).nextAttemptAt).not.toBeNull();
      fail = false;
      await pool.query(
        'UPDATE public.result_email_outbox SET next_attempt_at=now() WHERE match_id=$1',
        [resultId],
      );
      const retried = await Promise.all([queue.flush(), queue.flush()]);
      expect(retried.reduce((n, r) => n + r.sent, 0)).toBe(2);
      expect(accepted).toHaveLength(2);
      expect(await queue.status()).toMatchObject({ due: 0, retrying: 0, pending: 0 });
      expect(new Set(accepted.map((m) => m.idempotencyKey)).size).toBe(2);
      await queue.flush();
      expect(accepted).toHaveLength(2);
      const staleId = crypto.randomUUID();
      fail = true;
      state = await service.load(users[1]);
      await enabledService.execute(
        users[1],
        { type: 'submitCasual', result: { ...result, id: staleId } },
        state.revision!,
      );
      await command({ type: 'reviewCasual', id: staleId, approve: true, reason: '' }, users[2]);
      fail = false;
      await pool.query(
        'UPDATE public.result_email_outbox SET next_attempt_at=now() WHERE match_id=$1',
        [staleId],
      );
      expect((await queue.flush()).skipped).toBe(2);
      expect(accepted).toHaveLength(2);
      await expect(enabledService.resultEmailStatus(users[1], true)).rejects.toThrow(
        'Administrator',
      );
      const grants = await pool.query(
        "SELECT has_table_privilege('anon','public.result_email_outbox','SELECT') AS anon,has_table_privilege('authenticated','public.result_email_outbox','INSERT') AS client",
      );
      expect(grants.rows[0]).toEqual({ anon: false, client: false });
    });
    it('manages draft enrollment, deletion and early ending without changing the schema', async () => {
      let state = await command({
        type: 'createSeason',
        name: `${prefix} disposable`,
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const disposable = state.selectedSeasonId;
      state = await command({
        type: 'addSeasonPlayer',
        seasonId: disposable,
        playerId: profiles[4],
        dueDate: addDays(londonDate(new Date()), 14),
      });
      expect(state.seasons.find((s) => s.id === disposable)!.participantIds).toHaveLength(5);
      await command({ type: 'generate', seasonId: disposable });
      await expect(
        command(
          { type: 'deleteSeason', seasonId: disposable, confirmName: `${prefix} disposable` },
          users[1],
        ),
      ).rejects.toThrow('Administrator');
      state = await command({
        type: 'deleteSeason',
        seasonId: disposable,
        confirmName: `${prefix} disposable`,
      });
      expect(state.seasons.some((s) => s.id === disposable)).toBe(false);
      expect(
        (
          await pool.query(
            'SELECT count(*)::int AS total FROM public.fixtures WHERE season_id=$1',
            [disposable],
          )
        ).rows[0].total,
      ).toBe(0);
      state = await command({
        type: 'createSeason',
        name: `${prefix} ended`,
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const ended = state.selectedSeasonId;
      state = await command({ type: 'generate', seasonId: ended });
      const fixture = state.fixtures.find((f) => f.seasonId === ended)!;
      const home = state.participants.find((p) => p.id === fixture.homeId)!.playerIds[0];
      const away = state.participants.find((p) => p.id === fixture.awayId)!.playerIds[0];
      await command(
        { type: 'submit', fixtureId: fixture.id, score: { home: 2, away: 0 } },
        users[profiles.indexOf(home)],
      );
      await command(
        { type: 'review', fixtureId: fixture.id, approve: true, reason: '' },
        users[profiles.indexOf(away)],
      );
      state = await command({ type: 'endSeason', seasonId: ended, reason: 'Test season finished' });
      expect(state.seasons.find((s) => s.id === ended)!.status).toBe('complete');
      expect(state.fixtures.find((f) => f.id === fixture.id)!.history).toHaveLength(2);
      expect(
        state.fixtures
          .filter((f) => f.seasonId === ended && f.id !== fixture.id)
          .every((f) => f.status === 'cancelled' && f.history.at(-1)?.action === 'cancelled'),
      ).toBe(true);
      await expect(
        command({ type: 'deleteSeason', seasonId: ended, confirmName: `${prefix} ended` }),
      ).rejects.toThrow('history');
    });
    it('creates an empty draft and allows colleagues to join before fixture generation', async () => {
      let state = await command({
        type: 'createSeason',
        name: prefix + ' empty draft',
        startDate: londonDate(new Date()),
        participantIds: [],
        roundsPerWeek: 2,
      });
      const id = state.selectedSeasonId;
      expect(state.seasons.find((s) => s.id === id)!.participantIds).toHaveLength(0);
      await expect(command({ type: 'generate', seasonId: id })).rejects.toThrow(
        'At least four players',
      );
      for (const user of users.slice(0, 4))
        await command({ type: 'joinSeason', seasonId: id }, user);
      state = await command({ type: 'generate', seasonId: id });
      expect(state.seasons.find((s) => s.id === id)!.participantIds).toHaveLength(4);
      expect(state.fixtures.filter((f) => f.seasonId === id)).toHaveLength(6);
    });
    it('previews and manually sends the weekly newsletter once with administrator authorization', async () => {
      // The disposable database retains earlier test weeks; isolate this newsletter run.
      await pool.query("DELETE FROM public.result_email_outbox WHERE purpose='newsletter'");
      const messages: EmailMessage[] = [];
      const queue = new ResultEmailQueue(
        pool,
        auth,
        {
          send: async (m) => {
            messages.push(m);
          },
        },
        true,
        config.appUrl,
        config.emailDomains,
      );
      const newsletters = new LeagueService(pool, auth, config.emailDomains, queue, config.appUrl);
      let created = await command({
        type: 'createSeason',
        name: prefix + ' manual newsletter',
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const newsletterSeasonId = created.selectedSeasonId;
      created = await command({ type: 'generate', seasonId: newsletterSeasonId });
      await expect(newsletters.adminNewsletter(users[1])).rejects.toThrow('Administrator');
      const preview = await newsletters.adminNewsletter(users[0]);
      if (!('previewKey' in preview)) throw new Error('Expected preview');
      expect(preview.recipientCount).toBeGreaterThanOrEqual(5);
      expect(preview.html).toContain('/brand/virtuoso-gradient.png');
      expect(preview.alreadyQueued).toBe(false);
      expect(messages).toHaveLength(0);
      const fixture = created.fixtures.find((f) => f.seasonId === newsletterSeasonId)!;
      await command({
        type: 'postpone',
        fixtureId: fixture.id,
        dueDate: fixture.dueDate,
        reason: 'Updated after preview',
      });
      await expect(newsletters.adminNewsletter(users[0], preview.previewKey)).rejects.toThrow(
        'changed',
      );
      const updated = await newsletters.adminNewsletter(users[0]);
      if (!('previewKey' in updated)) throw new Error('Expected preview');
      await expect(newsletters.adminNewsletter(users[1], updated.previewKey)).rejects.toThrow(
        'Administrator',
      );
      const attempts = await Promise.allSettled(
        [1, 2].map(() => newsletters.adminNewsletter(users[0], updated.previewKey)),
      );
      expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(messages).toHaveLength(updated.recipientCount);
      expect(new Set(messages.map((m) => m.recipient)).size).toBe(messages.length);
      expect(
        ((await newsletters.adminNewsletter(users[0])) as { alreadyQueued: boolean }).alreadyQueued,
      ).toBe(true);
      await expect(newsletters.adminNewsletter(users[0], updated.previewKey)).rejects.toThrow(
        'already been queued',
      );
    });
    it('continues a newsletter queue beyond one HTTP batch without duplicates', async () => {
      const messages: EmailMessage[] = [];
      const queue = new ResultEmailQueue(
        pool,
        auth,
        {
          send: async (message) => {
            messages.push(message);
          },
        },
        true,
        config.appUrl,
        config.emailDomains,
      );
      // Clear any eligible old local-test jobs through the real worker (no real provider).
      while ((await queue.status()).due > 0) await queue.flush(20);
      messages.length = 0;
      const state = await command({
        type: 'createSeason',
        name: prefix + ' multi-batch',
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      await command({ type: 'generate', seasonId: state.selectedSeasonId });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await queue.enqueueScheduled(
          client,
          Array.from({ length: 25 }, () => ({
            eventId: crypto.randomUUID(),
            recipientId: profiles[1],
            purpose: 'newsletter' as const,
            kind: null,
            matchId: null,
            subject: 'Local fake newsletter',
            body: 'Local test only',
          })),
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const sender = new LeagueService(pool, auth, config.emailDomains, queue);
      const first = await sender.resultEmailStatus(users[0], true);
      expect(messages).toHaveLength(20);
      expect(first).toMatchObject({ due: 5 });
      await sender.runAutomation('emails');
      expect(messages).toHaveLength(25);
      expect(new Set(messages.map((m) => m.idempotencyKey)).size).toBe(25);
      expect(await queue.status()).toMatchObject({ due: 0 });
      await sender.runAutomation('emails');
      expect(messages).toHaveLength(25);
      // Check Cron setup inside a rolled-back local transaction: never activate jobs.
      const cron = await pool.connect();
      try {
        await cron.query('BEGIN');
        await cron.query(readFileSync('supabase/cron/setup.sql', 'utf8'));
        const job = (
          await cron.query("SELECT schedule FROM cron.job WHERE jobname='vpl-email-delivery'")
        ).rows[0];
        expect(job.schedule).toBe('* * * * *');
      } finally {
        await cron.query('ROLLBACK');
        cron.release();
      }
    });
    it('persists private join requests, alerts administrators and accepts draft/active enrollment atomically', async () => {
      const sent: EmailMessage[] = [];
      const queue = new ResultEmailQueue(
        pool,
        auth,
        {
          send: async (m) => {
            sent.push(m);
          },
        },
        true,
        config.appUrl,
        config.emailDomains,
      );
      const joining = new LeagueService(pool, auth, config.emailDomains, queue, config.appUrl);
      let created = await command({
        type: 'createSeason',
        name: prefix + ' join draft',
        startDate: addDays(londonDate(new Date()), 7),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const id = created.selectedSeasonId;
      const submit = async (seasonId: string) => {
        const before = await joining.load(users[4]);
        const attempts = await Promise.allSettled(
          [1, 2].map(() =>
            joining.execute(users[4], { type: 'requestSeasonJoin', seasonId }, before.revision!),
          ),
        );
        expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const mine = await joining.load(users[4]);
        const request = mine.joinRequests!.find((r) => r.seasonId === seasonId)!;
        expect(request).toMatchObject({ playerId: profiles[4], status: 'pending' });
        expect((await joining.load(users[1])).joinRequests!.some((r) => r.id === request.id)).toBe(
          false,
        );
        expect((await joining.publicState()).joinRequests).toBeUndefined();
        const admin = await joining.load(users[0]);
        expect(admin.notifications.some((n) => n.joinRequestId === request.id && !n.read)).toBe(
          true,
        );
        expect(
          sent.some(
            (m) => m.subject === 'New league join request' && m.recipient === users[0].email,
          ),
        ).toBe(true);
        await expect(
          command(
            {
              type: 'reviewSeasonJoin',
              id: request.id,
              approve: true,
              dueDate: addDays(londonDate(new Date()), 14),
            },
            users[4],
          ),
        ).rejects.toThrow('Administrator');
        return request;
      };
      const draftBefore = await joining.load(users[4]);
      const direct = await Promise.allSettled(
        [1, 2].map(() =>
          joining.execute(users[4], { type: 'joinSeason', seasonId: id }, draftBefore.revision!),
        ),
      );
      expect(direct.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        sent.filter(
          (m) => m.subject === 'Your league place is confirmed' && m.recipient === users[4].email,
        ),
      ).toHaveLength(1);
      expect(sent.some((m) => m.subject === 'New league join request')).toBe(false);
      let request = (await joining.load(users[4])).joinRequests!.find((r) => r.seasonId === id)!;
      expect(request.status).toBe('approved');
      expect(
        (await service.load(users[0])).seasons.find((s) => s.id === id)!.participantIds,
      ).toHaveLength(5);
      expect((await service.load(users[0])).fixtures.some((f) => f.seasonId === id)).toBe(false);
      created = await command({
        type: 'createSeason',
        name: prefix + ' join active',
        startDate: londonDate(new Date()),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      const active = created.selectedSeasonId;
      const published = await command({ type: 'generate', seasonId: active });
      const original = published.fixtures.filter((f) => f.seasonId === active);
      request = await submit(active);
      const before = await joining.load(users[0]);
      const approvals = await Promise.allSettled(
        [1, 2].map(() =>
          joining.execute(
            users[0],
            {
              type: 'reviewSeasonJoin',
              id: request.id,
              approve: true,
              dueDate: addDays(londonDate(new Date()), 14),
            },
            before.revision!,
          ),
        ),
      );
      expect(approvals.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        sent.filter(
          (m) => m.subject === 'Your league place is confirmed' && m.recipient === users[4].email,
        ),
      ).toHaveLength(2);
      const saved = await service.load(users[0]);
      const fixtures = saved.fixtures.filter((f) => f.seasonId === active);
      expect(fixtures).toHaveLength(10);
      expect(fixtures.filter((f) => original.some((old) => old.id === f.id))).toEqual(original);
      expect(
        fixtures.filter(
          (f) => !original.some((old) => old.id === f.id) && f.status === 'scheduled',
        ),
      ).toHaveLength(4);
      expect(
        (await service.load(users[4])).notifications.some((n) => n.joinRequestId === request.id),
      ).toBe(true);
      expect(
        (
          await pool.query(
            `SELECT has_table_privilege('anon','public.season_join_requests','SELECT') AS anon,has_table_privilege('authenticated','public.season_join_requests','INSERT') AS client`,
          )
        ).rows[0],
      ).toEqual({ anon: false, client: false });
    });
    it('persists casual singles and doubles, opposing approval, corrections and void history', async () => {
      const id = crypto.randomUUID();
      const before = await service.load(users[1]);
      const result = {
        id,
        homePlayerIds: [profiles[1]],
        awayPlayerIds: [profiles[2]],
        playedOn: '2026-01-01',
        bestOf: 3 as const,
        score: { home: 2, away: 1 },
      };
      await command({ type: 'submitCasual', result }, users[1]);
      await expect(
        command({ type: 'reviewCasual', id, approve: true, reason: '' }, users[1]),
      ).rejects.toThrow('opposing');
      await expect(
        command({ type: 'reviewCasual', id, approve: true, reason: '' }, users[3]),
      ).rejects.toThrow('opposing');
      expect((await service.publicState()).casualResults?.some((r) => r.id === id)).toBe(false);
      const loaded = await service.load(users[2]);
      const notice = loaded.notifications.find((n) => n.casualResultId === id)!;
      expect(notice).toMatchObject({
        userId: profiles[2],
        seasonId: null,
        kind: 'approval',
        read: false,
      });
      expect(
        (await service.load(users[1])).notifications.some((n) => n.casualResultId === id),
      ).toBe(false);
      await command({ type: 'readNotifications', ids: [notice.id] }, users[2]);
      expect(
        (await service.load(users[2])).notifications.find((n) => n.id === notice.id)!.read,
      ).toBe(true);
      loaded.revision = (await service.load(users[2])).revision;
      const approvals = await Promise.allSettled(
        [1, 2].map(() =>
          service.execute(
            users[2],
            { type: 'reviewCasual', id, approve: true, reason: '' },
            loaded.revision!,
          ),
        ),
      );
      expect(approvals.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((await service.load(users[1])).fixtures).toEqual(before.fixtures);
      expect(
        (await service.publicState()).casualResults?.find((r) => r.id === id)?.history,
      ).toEqual([]);
      await command(
        { type: 'resolveCasual', id, score: { home: 2, away: 0 }, reason: 'Players checked' },
        users[0],
      );
      await command({ type: 'voidCasual', id, reason: 'Duplicate' }, users[0]);
      expect(
        (await service.load(users[0]))
          .casualResults!.find((r) => r.id === id)!
          .history.map((h) => h.action),
      ).toEqual(['submitted', 'approved', 'corrected', 'cancelled']);
      const doublesId = crypto.randomUUID();
      await command(
        {
          type: 'submitCasual',
          result: {
            ...result,
            id: doublesId,
            homePlayerIds: [profiles[1], profiles[3]],
            awayPlayerIds: [profiles[2], profiles[4]],
          },
        },
        users[1],
      );
      // Exercise the migration's recovery query for a previously missed doubles request.
      const migration = readFileSync(
        new URL(
          '../../supabase/migrations/20261023000100_casual_notifications.sql',
          import.meta.url,
        ),
        'utf8',
      );
      const backfill = migration.slice(
        migration.indexOf('INSERT INTO public.notifications'),
        migration.lastIndexOf('COMMIT;'),
      );
      await pool.query('DELETE FROM public.notifications WHERE casual_result_id=$1', [doublesId]);
      await pool.query(backfill);
      await pool.query(backfill);
      const recovered = await pool.query(
        'SELECT user_id,season_id,read_at FROM public.notifications WHERE casual_result_id=$1 ORDER BY user_id',
        [doublesId],
      );
      expect(recovered.rows.map((n) => n.user_id).sort()).toEqual(
        [profiles[2], profiles[4]].sort(),
      );
      expect(recovered.rows.every((n) => n.season_id === null && n.read_at === null)).toBe(true);
      await expect(
        command({ type: 'reviewCasual', id: doublesId, approve: true, reason: '' }, users[3]),
      ).rejects.toThrow('opposing');
      await command({ type: 'reviewCasual', id: doublesId, approve: true, reason: '' }, users[4]);
      expect(
        (await service.load(users[0])).casualResults!.find((r) => r.id === doublesId)!.status,
      ).toBe('confirmed');
      const grants = await pool.query(
        "SELECT has_table_privilege('anon','public.casual_results','SELECT') AS anon,has_table_privilege('authenticated','public.casual_results','INSERT') AS client",
      );
      expect(grants.rows[0]).toEqual({ anon: false, client: false });
      await expect(
        pool.query('UPDATE public.casual_results SET history=$2 WHERE id=$1', [doublesId, '[]']),
      ).rejects.toThrow();
    });
    it('adds a late player atomically and rejects concurrent duplicate joins', async () => {
      const created = await command({
        type: 'createSeason',
        name: `${prefix} late entry`,
        startDate: londonDate(new Date()),
        roundsPerWeek: 2,
        participantIds: profiles.slice(0, 4),
      });
      const lateSeason = created.seasons.find((s) => s.name === `${prefix} late entry`)!;
      const published = await command({ type: 'generate', seasonId: lateSeason.id });
      const oldMatches = published.fixtures.filter((f) => f.seasonId === lateSeason.id);
      const lateCommand = {
        type: 'addSeasonPlayer' as const,
        seasonId: lateSeason.id,
        playerId: profiles[4],
        dueDate: addDays(londonDate(new Date()), 14),
      };
      await expect(command(lateCommand, users[1])).rejects.toThrow('Administrator');
      const revision = (await service.load(users[0])).revision!;
      const results = await Promise.allSettled([
        service.execute(users[0], lateCommand, revision),
        service.execute(users[0], lateCommand, revision),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      const saved = await service.load(users[0]);
      const matches = saved.fixtures.filter((f) => f.seasonId === lateSeason.id);
      expect(matches).toHaveLength(10);
      expect(matches.filter((f) => oldMatches.some((old) => old.id === f.id))).toEqual(oldMatches);
      expect(
        matches.filter(
          (f) => !oldMatches.some((old) => old.id === f.id) && f.status === 'scheduled',
        ),
      ).toHaveLength(4);
      expect(saved.seasons.find((s) => s.id === lateSeason.id)!.participantIds).toHaveLength(5);
      expect(
        (
          await pool.query(
            'SELECT count(*)::integer AS count FROM public.season_participants WHERE season_id=$1',
            [lateSeason.id],
          )
        ).rows[0].count,
      ).toBe(5);
      await expect(command(lateCommand)).rejects.toThrow('already');
    });
    afterAll(async () => {
      // Preserve audit history; deactivate test identities and release test reservations.
      if (profiles.length)
        await pool.query(
          "UPDATE public.table_bookings SET status='cancelled' WHERE owner_id=ANY($1::uuid[]) AND status='reserved'",
          [profiles],
        );
      for (const user of users) await auth.auth.admin.deleteUser(user.id);
      await pool.end();
    }, 30000);
    it('validates real Auth tokens, ignores metadata roles, and rejects missing/forged tokens', async () => {
      expect((await service.identity(tokens[1])).id).toBe(users[1].id);
      // Earlier season tests may have enrolled this account; Auth metadata must
      // still never promote it to administrator.
      expect((await service.me(users[1])).role).not.toBe('admin');
      expect((await handler(new Request('http://localhost/api/state'))).status).toBe(401);
      expect(
        (
          await handler(
            new Request('http://localhost/api/state', {
              headers: { Authorization: 'Bearer forged' },
            }),
          )
        ).status,
      ).toBe(401);
    });
    it('enforces invitation domain/admin/delivery gates without sending email', async () => {
      const request = (token: string, email: string) =>
        new Request('http://localhost/api/admin/invitations', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Test', email }),
        });
      expect((await handler(request(tokens[1], 'test@virtuoso.tech'))).status).toBe(403);
      expect((await handler(request(tokens[0], 'test@evil.example'))).status).toBe(400);
      expect((await handler(request(tokens[0], 'test@virtuoso.tech'))).status).toBe(503);
    });
    it('any-domain access still requires an invitation and an active profile', async () => {
      const allDomains = new LeagueService(pool, auth, ['*']);
      const client = createClient(config.supabaseUrl, process.env.SUPABASE_PUBLIC_KEY!, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const invitation = await auth.auth.admin.generateLink({
        type: 'invite',
        email: `vpl-personal-${Date.now()}@example.net`,
      });
      if (invitation.error) throw invitation.error;
      users.push(invitation.data.user);
      const accepted = await client.auth.verifyOtp({
        token_hash: invitation.data.properties.hashed_token,
        type: 'invite',
      });
      if (accepted.error) throw accepted.error;
      const token = accepted.data.session!.access_token;
      const user = await allDomains.identity(token);
      expect(user.id).toBe(invitation.data.user.id);
      await expect(service.identity(token)).rejects.toThrow('confirmed invited account');
      const profile = await allDomains.me(user);
      expect(profile.role).toBe('colleague');
      await pool.query('UPDATE public.profiles SET active=false WHERE id=$1', [profile.id]);
      await expect(allDomains.load(user)).rejects.toThrow('inactive');

      const email = `vpl-not-invited-${Date.now()}@example.net`;
      const password = `Local-only-${crypto.randomUUID()}`;
      const created = await auth.auth.admin.createUser({ email, password, email_confirm: true });
      if (created.error) throw created.error;
      users.push(created.data.user);
      const login = await client.auth.signInWithPassword({ email, password });
      if (login.error) throw login.error;
      await expect(allDomains.identity(login.data.session!.access_token)).rejects.toThrow(
        'confirmed invited account',
      );
    });
    it('synchronizes self and administrator name edits to Auth without replacing other metadata', async () => {
      const before = await auth.auth.admin.getUserById(users[1].id);
      if (before.error) throw before.error;
      const untouched = await auth.auth.admin.getUserById(users[2].id);
      const renamed = await command(
        { type: 'updateProfile', name: '  Updated colleague  ' },
        users[1],
      );
      expect(renamed.players.find((p) => p.id === profiles[1])!.name).toBe('Updated colleague');
      let account = await auth.auth.admin.getUserById(users[1].id);
      expect(account.error).toBeNull();
      expect(account.data.user!.user_metadata).toEqual({
        ...before.data.user.user_metadata,
        name: 'Updated colleague',
      });
      await command({
        type: 'savePlayer',
        id: profiles[1],
        name: 'Administrator edited',
        department: '',
        active: true,
      });
      account = await auth.auth.admin.getUserById(users[1].id);
      expect(account.data.user!.user_metadata).toEqual({
        ...before.data.user.user_metadata,
        name: 'Administrator edited',
      });
      expect((await auth.auth.admin.getUserById(users[2].id)).data.user!.user_metadata).toEqual(
        untouched.data.user!.user_metadata,
      );
      await expect(
        command(
          {
            type: 'savePlayer',
            id: profiles[2],
            name: 'Unauthorized',
            department: '',
            active: true,
          },
          users[1],
        ),
      ).rejects.toThrow('Administrator');
    });
    it('rejects inactive accounts with still-valid tokens', async () => {
      await pool.query('UPDATE public.profiles SET active=false WHERE id=$1', [profiles[4]]);
      expect(
        (
          await handler(
            new Request('http://localhost/api/state', {
              headers: { Authorization: `Bearer ${tokens[4]}` },
            }),
          )
        ).status,
      ).toBe(403);
      await pool.query('UPDATE public.profiles SET active=true WHERE id=$1', [profiles[4]]);
    });
    it('reuses existing identities, creates a season and publishes a unique schedule transactionally', async () => {
      const state = await service.load(users[0]);
      const entries = state.participants.filter((p) =>
        p.playerIds.some((id) => profiles.slice(0, 4).includes(id)),
      );
      let next = await command({
        type: 'createSeason',
        name: prefix,
        startDate: londonDate(),
        participantIds: profiles.slice(0, 4),
        roundsPerWeek: 2,
      });
      seasonId = next.selectedSeasonId;
      expect(next.seasons.find((s) => s.id === seasonId)!.participantIds.sort()).toEqual(
        entries.map((p) => p.id).sort(),
      );
      next = await command({ type: 'generate', seasonId });
      expect(next.fixtures.filter((f) => f.seasonId === seasonId)).toHaveLength(6);
      await expect(command({ type: 'generate', seasonId })).rejects.toThrow();
    });
    it('persists fixture adjustments, leave, notices and idempotent administrator reminders', async () => {
      let state = await service.load(users[0]);
      const fixture = state.fixtures.find((f) => f.seasonId === seasonId)!;
      await command({
        type: 'reschedule',
        fixtureId: fixture.id,
        dueDate: londonDate(),
        reason: 'Local test catch-up',
      });
      state = await command({
        type: 'postpone',
        fixtureId: fixture.id,
        dueDate: londonDate(),
        reason: 'Agreed catch-up',
      });
      expect(state.fixtures.find((f) => f.id === fixture.id)!.history.map((h) => h.action)).toEqual(
        ['rescheduled', 'postponed'],
      );
      await expect(service.reminders(users[1])).rejects.toThrow('Administrator');
      expect((await service.reminders(users[0])).created).toBeGreaterThan(0);
      expect((await service.reminders(users[0])).created).toBe(0);
      await command({ type: 'announce', seasonId, title: 'Local notice', body: 'Catch-up week' });
      state = await service.load(users[1]);
      const notice = state.notifications.find((n) => n.seasonId === seasonId)!;
      await command({ type: 'readNotifications', ids: [notice.id] }, users[1]);
      expect(
        (await service.load(users[1])).notifications.find((n) => n.id === notice.id)!.read,
      ).toBe(true);
    });
    it('submits, rejects self/third-party approval, races two approvals, and appends exactly one approval event', async () => {
      let state = await service.load(users[0]);
      const f = state.fixtures.find((f) => f.seasonId === seasonId)!;
      const home = state.participants.find((p) => p.id === f.homeId)!.playerIds[0],
        away = state.participants.find((p) => p.id === f.awayId)!.playerIds[0];
      const homeUser = users[profiles.indexOf(home)],
        awayUser = users[profiles.indexOf(away)];
      state = await command(
        { type: 'submit', fixtureId: f.id, score: { home: 2, away: 1 } },
        homeUser,
      );
      expect(
        standings(
          state.seasons.find((s) => s.id === seasonId)!,
          state.fixtures,
        ).every((r) => r.played === 0),
      ).toBe(true);
      await expect(
        command({ type: 'review', fixtureId: f.id, approve: true, reason: '' }, homeUser),
      ).rejects.toThrow();
      await expect(
        command({ type: 'review', fixtureId: f.id, approve: true, reason: '' }, users[4]),
      ).rejects.toThrow();
      const revision = (await service.load(awayUser)).revision!;
      const results = await Promise.allSettled(
        [1, 2].map(() =>
          service.execute(
            awayUser,
            { type: 'review', fixtureId: f.id, approve: true, reason: '' },
            revision,
          ),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const saved = (await service.load(users[0])).fixtures.find((x) => x.id === f.id)!;
      expect(saved.status).toBe('confirmed');
      expect(saved.history.map((h) => h.action)).toEqual([
        'rescheduled',
        'postponed',
        'submitted',
        'approved',
      ]);
    });
    it('disputes and admin corrections retain history and update derived standings', async () => {
      let state = await service.load(users[0]);
      const f = state.fixtures.find((f) => f.seasonId === seasonId && f.status === 'scheduled')!;
      const home =
          users[profiles.indexOf(state.participants.find((p) => p.id === f.homeId)!.playerIds[0])],
        away =
          users[profiles.indexOf(state.participants.find((p) => p.id === f.awayId)!.playerIds[0])];
      await command({ type: 'submit', fixtureId: f.id, score: { home: 2, away: 0 } }, home);
      await command(
        { type: 'review', fixtureId: f.id, approve: false, reason: 'Frame reversed' },
        away,
      );
      state = await command({
        type: 'correct',
        fixtureId: f.id,
        score: { home: 0, away: 2 },
        reason: 'Both players agreed',
      });
      expect(state.fixtures.find((x) => x.id === f.id)!.history.map((h) => h.action)).toEqual([
        'submitted',
        'disputed',
        'corrected',
      ]);
      const totals = await pool.query(
        'SELECT sum(won)::integer AS wins FROM public.regular_season_totals WHERE season_id=$1',
        [seasonId],
      );
      expect(totals.rows[0].wins).toBe(2);
    });
    it('serializes pool/table-tennis reservations and enforces owner/admin access', async () => {
      const state = await service.load(users[4]);
      let slot: string | undefined;
      for (let i = 0; i <= 7 && !slot; i++)
        slot = availableSlots(state, addDays(londonDate(), i), 30, new Date())[0];
      expect(slot).toBeTruthy();
      const booking = {
        kind: 'casual' as const,
        startAt: slot!,
        duration: 30 as const,
        guestIds: [],
      };
      const results = await Promise.allSettled(
        (['pool', 'table_tennis'] as const).map((sport) =>
          service.execute(
            users[4],
            { type: 'saveBooking', booking: { ...booking, sport } },
            state.revision!,
          ),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const next = await service.load(users[4]);
      const b = next.bookings.find((b) => b.ownerId === profiles[4] && b.status === 'reserved')!;
      expect(['pool', 'table_tennis']).toContain(b.sport);
      const tennis = await command(
        { type: 'saveBooking', id: b.id, booking: { ...booking, sport: 'table_tennis' } },
        users[4],
      );
      expect(tennis.bookings.find((row) => row.id === b.id)!.sport).toBe('table_tennis');
      expect((await service.publicState()).bookings.find((row) => row.id === b.id)!.sport).toBe(
        'table_tennis',
      );
      await expect(
        pool.query("UPDATE public.table_bookings SET sport='invalid' WHERE id=$1", [b.id]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query("UPDATE public.table_bookings SET kind='league' WHERE id=$1", [b.id]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          "INSERT INTO public.table_bookings(owner_id,kind,sport,start_at,end_at,duration) SELECT owner_id,kind,'pool',start_at,end_at,duration FROM public.table_bookings WHERE id=$1",
          [b.id],
        ),
      ).rejects.toMatchObject({ code: '23P01' });
      await expect(command({ type: 'cancelBooking', id: b.id }, users[1])).rejects.toThrow('owner');
      await command({ type: 'cancelBooking', id: b.id }, users[4]);
    });
    it('races two bookings for the same fixture at different times', async () => {
      const state = await service.load(users[0]);
      const f = state.fixtures.find((f) => f.seasonId === seasonId && f.status === 'scheduled')!;
      let slots: string[] = [];
      for (let i = 0; i <= 7 && slots.length < 3; i++)
        slots = availableSlots(state, addDays(londonDate(), i), 15, new Date());
      const results = await Promise.allSettled(
        [slots[0], slots[2]].map((startAt) =>
          service.execute(
            users[0],
            {
              type: 'saveBooking',
              booking: { kind: 'league', fixtureId: f.id, startAt, duration: 15, guestIds: [] },
            },
            state.revision!,
          ),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const b = (await service.load(users[0])).bookings.find((b) => b.fixtureId === f.id)!;
      await command({ type: 'cancelBooking', id: b.id });
    });
    it('keeps private data out of other accounts and out of the public HUD', async () => {
      await pool.query(
        "INSERT INTO public.availability(profile_id,from_date,to_date,reason) VALUES($1,'2027-01-01','2027-01-02','PRIVATE-REASON')",
        [profiles[1]],
      );
      const regular = await service.load(users[2]);
      expect(regular.availability.some((a) => a.reason === 'PRIVATE-REASON')).toBe(false);
      expect(regular.notifications.every((n) => n.userId === profiles[2])).toBe(true);
      const display = await service.display();
      expect(JSON.stringify(display)).not.toContain('PRIVATE-REASON');
      expect(JSON.stringify(display)).not.toContain('auth_user_id');
    });
    it('rejects deleted Auth users even with a previously valid access token and preserves their profile', async () => {
      const bucket = await auth.storage.createBucket('profile-photos', { public: false });
      if (bucket.error && !bucket.error.message.toLowerCase().includes('already exists'))
        throw bucket.error;
      await expect(command({ type: 'deleteUser', id: profiles[4] }, users[1])).rejects.toThrow(
        'Administrator',
      );
      await expect(command({ type: 'deleteUser', id: profiles[0] })).rejects.toThrow('own account');
      const deleted = await command({ type: 'deleteUser', id: profiles[4] });
      expect(deleted.players.find((p) => p.id === profiles[4])).toMatchObject({
        name: 'Deleted user',
        active: false,
        deleted: true,
      });
      await expect(
        command({
          type: 'savePlayer',
          id: profiles[4],
          name: 'Restore',
          department: '',
          active: true,
        }),
      ).rejects.toThrow('Deleted accounts');
      expect(
        (
          await handler(
            new Request('http://localhost/api/state', {
              headers: { Authorization: `Bearer ${tokens[4]}` },
            }),
          )
        ).status,
      ).toBe(401);
      const row = await pool.query('SELECT active,auth_user_id FROM public.profiles WHERE id=$1', [
        profiles[4],
      ]);
      expect(row.rows[0]).toEqual({ active: false, auth_user_id: null });
    });
    it('completes regular fixtures, automatically seeds playoffs, and advances to an approved champion', async () => {
      async function play(id: string) {
        const state = await service.load(users[0]),
          f = state.fixtures.find((f) => f.id === id)!;
        const home =
            users[
              profiles.indexOf(state.participants.find((p) => p.id === f.homeId)!.playerIds[0])
            ],
          away =
            users[
              profiles.indexOf(state.participants.find((p) => p.id === f.awayId)!.playerIds[0])
            ];
        await command(
          { type: 'submit', fixtureId: id, score: { home: Math.ceil(f.bestOf / 2), away: 0 } },
          home,
        );
        await command({ type: 'review', fixtureId: id, approve: true, reason: '' }, away);
      }
      let state = await service.load(users[0]);
      for (const f of state.fixtures.filter(
        (f) => f.seasonId === seasonId && f.status === 'scheduled',
      ))
        await play(f.id);
      state = await service.load(users[0]);
      expect(state.seasons.find((s) => s.id === seasonId)!.qualifiers).toHaveLength(4);
      const semis = state.fixtures.filter(
        (f) => f.seasonId === seasonId && f.stage === 'semifinal',
      );
      expect(semis).toHaveLength(2);
      expect(semis.every((f) => f.bestOf === 5)).toBe(true);
      expect(semis.map((f) => f.bracketSlot)).toEqual([1, 2]);
      for (const f of semis) await play(f.id);
      state = await service.load(users[0]);
      const final = state.fixtures.find((f) => f.seasonId === seasonId && f.stage === 'final')!;
      expect(final.bestOf).toBe(7);
      expect(final.homeId).toBe(semis[0].homeId);
      expect(final.awayId).toBe(semis[1].homeId);
      await play(final.id);
      state = await service.load(users[0]);
      expect(state.seasons.find((s) => s.id === seasonId)!.status).toBe('complete');
      expect(state.seasons.find((s) => s.id === seasonId)!.championId).toBe(final.homeId);
    });
    it('blocks public signup while invitation acceptance and password reset work with locally generated links', async () => {
      const email = `vpl-invite-${Date.now()}@virtuoso.tech`,
        password = `Local-only-${crypto.randomUUID()}`;
      const client = createClient(config.supabaseUrl, process.env.SUPABASE_PUBLIC_KEY!, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      expect((await client.auth.signUp({ email, password })).error).not.toBeNull();
      const invitation = await auth.auth.admin.generateLink({
        type: 'invite',
        email,
        options: { data: { name: `${prefix} invited` } },
      });
      if (invitation.error) throw invitation.error;
      users.push(invitation.data.user);
      profiles.push(
        (
          await pool.query('SELECT id FROM public.profiles WHERE auth_user_id=$1', [
            invitation.data.user.id,
          ])
        ).rows[0].id,
      );
      const accepted = await client.auth.verifyOtp({
        token_hash: invitation.data.properties.hashed_token,
        type: 'invite',
      });
      if (accepted.error) throw accepted.error;
      expect((await client.auth.updateUser({ password })).error).toBeNull();
      await client.auth.signOut();
      expect((await client.auth.signInWithPassword({ email, password })).error).toBeNull();
      const recovery = await auth.auth.admin.generateLink({ type: 'recovery', email });
      if (recovery.error) throw recovery.error;
      expect(
        (
          await client.auth.verifyOtp({
            token_hash: recovery.data.properties.hashed_token,
            type: 'recovery',
          })
        ).error,
      ).toBeNull();
      expect((await client.auth.updateUser({ password: `${password}-reset` })).error).toBeNull();
      await client.auth.signOut();
      expect(
        (await client.auth.signInWithPassword({ email, password: `${password}-reset` })).error,
      ).toBeNull();
    });
    it('backfills career achievements retrospectively and persists Break Master with separate opponent approval', async () => {
      const own: string[] = [];
      for (let n = 0; n < 2; n++) {
        let state = await command({
          type: 'createSeason',
          name: prefix + ' milestones ' + n,
          startDate: londonDate(),
          participantIds: profiles.slice(0, 4),
          roundsPerWeek: 2,
        });
        const id = state.selectedSeasonId;
        state = await command({ type: 'generate', seasonId: id });
        const entry = state.participants.find(
          (p) => p.playerIds.includes(profiles[1]) && p.kind === 'individual',
        )!.id;
        own.push(
          ...state.fixtures
            .filter((f) => f.seasonId === id && [f.homeId, f.awayId].includes(entry))
            .map((f) => f.id),
        );
      }
      let breakClaim = '';
      for (const [i, id] of own.entries()) {
        let state = await service.load(users[1]);
        const f = state.fixtures.find((f) => f.id === id)!;
        const home = state.participants.find((p) => p.id === f.homeId)!.playerIds[0];
        const away = state.participants.find((p) => p.id === f.awayId)!.playerIds[0];
        const opponent = home === profiles[1] ? away : home;
        const won = i < 5;
        const score = {
          home: (home === profiles[1]) === won ? 2 : 0,
          away: (home === profiles[1]) === won ? 0 : 2,
        };
        state = await command(
          {
            type: 'submit',
            fixtureId: id,
            score,
            ...(!won
              ? { badgeClaims: [{ badgeKey: 'break_master' as const, playerId: profiles[1] }] }
              : {}),
          },
          users[1],
        );
        if (!won)
          breakClaim = state.badgeAwards!.find(
            (a) => a.fixtureId === id && a.badgeKey === 'break_master',
          )!.id;
        await command(
          { type: 'review', fixtureId: id, approve: true, reason: '' },
          users[profiles.indexOf(opponent)],
        );
        if (!won) {
          expect(
            earnedBadges(await service.load(users[1]), profiles[1]).some(
              (a) => a.id === breakClaim,
            ),
          ).toBe(false);
          await command(
            { type: 'reviewBadge', id: breakClaim, approve: true },
            users[profiles.indexOf(opponent)],
          );
        }
      }
      const saved = await service.load(users[1]);
      expect(saved.extendedBadgesEnabled).toBe(true);
      expect(earnedBadges(saved, profiles[1]).some((a) => a.badgeKey === 'unbeaten_five')).toBe(
        true,
      );
      expect(earnedBadges(saved, profiles[1]).some((a) => a.id === breakClaim)).toBe(true);
      const publicState = await service.publicState();
      expect(publicState.publicBadges!.find((a) => a.id === breakClaim)).not.toHaveProperty(
        'history',
      );
      // A rollback-only transaction simulates historical results predating the
      // new badges, without erasing any retained test audit history.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO public.casual_results(home_player_id,home_partner_id,away_player_id,away_partner_id,played_on,best_of,home_score,away_score,status,submitted_by,history)
          SELECT $1,$2,$3,$4,current_date,7,4,0,'confirmed',$1,$5::jsonb FROM generate_series(1,25)`,
          [
            profiles[1],
            profiles[2],
            profiles[0],
            profiles[3],
            JSON.stringify([
              {
                id: crypto.randomUUID(),
                action: 'submitted',
                actorId: profiles[1],
                at: new Date().toISOString(),
              },
              {
                id: crypto.randomUUID(),
                action: 'approved',
                actorId: profiles[0],
                at: new Date().toISOString(),
              },
            ]),
          ],
        );
        const historic = await readState(client);
        const expected = milestoneBadgeTargets(historic)
          .filter((t) => profiles.slice(0, 4).includes(t.playerId))
          .map((t) => t.playerId + '/' + t.badgeKey)
          .sort();
        expect(expected).toContain(profiles[1] + '/unbeaten_five');
        expect(expected).toContain(profiles[1] + '/century_club');
        expect(expected).toContain(profiles[2] + '/century_club');
        await client.query(
          "DELETE FROM public.badge_awards WHERE player_id=ANY($1::uuid[]) AND badge_key=ANY($2::text[]) AND source='automatic'",
          [profiles.slice(0, 4), MILESTONE_BADGES],
        );
        const migration = readFileSync(
          'supabase/migrations/20261201000200_extra_achievements.sql',
          'utf8',
        );
        const backfill = migration.slice(
          migration.indexOf('WITH league AS ('),
          migration.lastIndexOf('COMMIT;'),
        );
        await client.query(backfill);
        const actual = async () =>
          (
            await client.query(
              "SELECT player_id,badge_key FROM public.badge_awards WHERE player_id=ANY($1::uuid[]) AND badge_key=ANY($2::text[]) AND source='automatic' AND status='confirmed'",
              [profiles.slice(0, 4), MILESTONE_BADGES],
            )
          ).rows
            .map((r) => r.player_id + '/' + r.badge_key)
            .sort();
        expect(await actual()).toEqual(expected);
        await client.query(backfill);
        expect(await actual()).toEqual(expected);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }, 60000);
  },
);
