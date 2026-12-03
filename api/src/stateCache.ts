import type { PoolClient } from 'pg';
import type { LeagueState } from '../../src/domain/types';
import { londonDate } from '../../src/domain/bookings';
import { readState } from './state';
import { shootoutPersonalBests, shootoutDoublesAvailableSql } from './shootoutProjection';
import { extendedBadgesAvailableSql } from './extendedBadges';
import { publicBadgeFilter } from './badgeProjection';

// Code-owned identifiers only. The outbox is deliberately absent: delivery retries
// do not change league data. Include child tables so edits/deletes cannot be missed.
const sharedTables = [
  'profiles',
  'participants',
  'participant_members',
  'seasons',
  'season_participants',
  'season_qualifiers',
  'fixtures',
  'result_events',
  'table_bookings',
  'booking_guests',
  'booking_settings',
  'announcements',
];

/** Hash inside PostgreSQL; only a small digest crosses the Supabase/Azure boundary.
 * No migration or timestamp assumptions: catches inserts, updates and deletes,
 * including SQL maintenance and writes from other Functions instances.
 */
export async function stateFingerprint(client: PoolClient, publicOnly: boolean): Promise<string> {
  const {
    rows: [optional],
  } = await client.query<{
    casual: boolean;
    badges: boolean;
    shootout: boolean;
    shootoutDoubles: boolean;
    extendedBadges: boolean;
  }>(
    `SELECT to_regclass('public.casual_results') IS NOT NULL AS casual, to_regclass('public.badge_awards') IS NOT NULL AS badges, to_regclass('public.shootout_attempts') IS NOT NULL AS shootout, ${shootoutDoublesAvailableSql} AS "shootoutDoubles", ${extendedBadgesAvailableSql} AS "extendedBadges"`,
  );
  const tables = [
    ...sharedTables,
    ...(optional.casual ? ['casual_results'] : []),
    ...(optional.badges ? ['badge_awards'] : []),
    ...(optional.shootout ? ['shootout_attempts'] : []),
    ...(publicOnly ? [] : ['availability', 'notifications', 'season_join_requests']),
  ];
  const digests = tables.map(
    (table) => `(SELECT md5(coalesce(string_agg(h,'' ORDER BY h),''))
    FROM (SELECT md5(${table === 'badge_awards' && publicOnly ? 'jsonb_build_array(t.id,t.player_id,t.badge_key,t.season_id,t.fixture_id,t.casual_result_id,t.created_at)::text' : 'to_jsonb(t)::text'}) AS h FROM ${table === 'shootout_attempts' && publicOnly ? `(${shootoutPersonalBests(!!optional.shootoutDoubles)})` : `public.${table}`} t ${table === 'badge_awards' && publicOnly ? `WHERE ${publicBadgeFilter('t')}` : ''}) hashes)`,
  );
  const {
    rows: [row],
  } = await client.query<{ fingerprint: string }>(
    `SELECT md5(concat_ws('|',${[...digests, optional.extendedBadges ? "'achievements-v2'" : "'achievements-v1'", optional.shootoutDoubles ? "'shootout-v2'" : "'shootout-v1'"].join(',')})) AS fingerprint`,
  );
  return row.fingerprint;
}

/** Two bounded, process-local entries. Each use checks the DB in the same repeatable
 * read transaction as a miss. Never use this cache for command validation/writes.
 */
export class StateCache {
  private full?: { key: string; state: LeagueState };
  private public?: { key: string; state: LeagueState };

  async read(client: PoolClient, publicOnly = false, now = new Date()): Promise<LeagueState> {
    const slot = publicOnly ? 'public' : 'full';
    // The public booking window rolls over at London midnight without a DB write.
    const key =
      (await stateFingerprint(client, publicOnly)) + (publicOnly ? `/${londonDate(now)}` : '');
    if (this[slot]?.key === key) return this[slot]!.state;
    const state = await readState(client, '', publicOnly, now);
    this[slot] = { key, state };
    return state;
  }
}
