// Shared by public reads and their fingerprint: no attempt history crosses the
// database boundary on TV reads, and slower attempts do not invalidate that cache.
export const shootoutDoublesAvailableSql = `EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema='public' AND table_name='shootout_attempts' AND column_name='partner_id')`;

export function shootoutPersonalBests(doubles: boolean): string {
  if (!doubles)
    return `SELECT DISTINCT ON (player_id)
  id,player_id,elapsed_cs,fouls,total_cs,played_on,created_at
  FROM public.shootout_attempts WHERE status='recorded'
  ORDER BY player_id,total_cs,created_at,id`;
  const pair =
    'least(player_id, coalesce(partner_id, player_id)), greatest(player_id, coalesce(partner_id, player_id))';
  return `SELECT DISTINCT ON (${pair})
    id,player_id,partner_id,elapsed_cs,fouls,total_cs,played_on,created_at
    FROM public.shootout_attempts WHERE status='recorded'
    ORDER BY ${pair},total_cs,created_at,id`;
}
