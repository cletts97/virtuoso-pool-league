// Shared by public reads and their fingerprint: no attempt history crosses the
// database boundary on TV reads, and slower attempts do not invalidate that cache.
export const shootoutPersonalBests = `SELECT DISTINCT ON (player_id)
  id,player_id,elapsed_cs,fouls,total_cs,played_on,created_at
  FROM public.shootout_attempts WHERE status='recorded'
  ORDER BY player_id,total_cs,created_at,id`;
