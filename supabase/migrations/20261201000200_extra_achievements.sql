BEGIN;
ALTER TABLE public.badge_awards DROP CONSTRAINT badge_awards_badge_key_check;
ALTER TABLE public.badge_awards ADD CONSTRAINT badge_awards_extended_types CHECK
  (badge_key IN ('season_champion','runner_up','league_leader','seven_ball','break_dish','reverse_dish',
    'break_master','century_club','unbeaten_five','giant_killer'));
ALTER TABLE public.badge_awards DROP CONSTRAINT badge_awards_check1;
ALTER TABLE public.badge_awards ADD CONSTRAINT badge_awards_claim_scope CHECK (
  (source='claim' AND badge_key IN ('seven_ball','break_dish','reverse_dish','break_master')
    AND submission_id IS NOT NULL AND num_nonnulls(fixture_id,casual_result_id)=1)
  OR (source<>'claim' AND submission_id IS NULL AND fixture_id IS NULL AND casual_result_id IS NULL));
ALTER TABLE public.badge_awards DROP CONSTRAINT badge_awards_check3;
ALTER TABLE public.badge_awards ADD CONSTRAINT badge_awards_automatic_types CHECK
  (source<>'automatic' OR badge_key IN ('season_champion','runner_up','league_leader','century_club','unbeaten_five','giant_killer'));
ALTER TABLE public.badge_awards ADD CONSTRAINT badge_awards_career_scope CHECK
  (badge_key NOT IN ('century_club','unbeaten_five','giant_killer') OR season_id IS NULL);
CREATE UNIQUE INDEX badge_awards_career_automatic_key ON public.badge_awards(player_id,badge_key)
  WHERE source='automatic' AND season_id IS NULL;

-- Historical achievement backfill. Use the original submission order, not round,
-- assigned week or approval date. Later losses do not erase an achieved streak.
-- Kept in parity with src/domain/milestoneBadges.ts by local integration checks.
WITH league AS (
  SELECT f.*,s.start_date,s.status AS season_status,s.champion_id,
    h.profile_id AS home_player,a.profile_id AS away_player,
    coalesce((SELECT e.occurred_at FROM public.result_events e
      WHERE e.fixture_id=f.id AND e.action='submitted' ORDER BY e.fixture_revision LIMIT 1),
      (f.due_date::timestamp + interval '12 hours') AT TIME ZONE 'UTC') AS played_at,
    coalesce((SELECT e.occurred_at FROM public.result_events e
      WHERE e.fixture_id=f.id AND e.action IN ('approved','auto_approved','corrected') ORDER BY e.fixture_revision LIMIT 1),
      (SELECT e.occurred_at FROM public.result_events e
        WHERE e.fixture_id=f.id AND e.action='submitted' ORDER BY e.fixture_revision LIMIT 1),
      (f.due_date::timestamp + interval '12 hours') AT TIME ZONE 'UTC') AS title_at
  FROM public.fixtures f JOIN public.seasons s ON s.id=f.season_id
  JOIN public.participants hp ON hp.id=f.home_id AND hp.kind='individual'
  JOIN public.participants ap ON ap.id=f.away_id AND ap.kind='individual'
  JOIN public.participant_members h ON h.participant_id=f.home_id
  JOIN public.participant_members a ON a.participant_id=f.away_id
  WHERE f.status='confirmed' AND s.status<>'draft' AND s.format='singles'
    AND (SELECT count(*) FROM public.participant_members WHERE participant_id=f.home_id)=1
    AND (SELECT count(*) FROM public.participant_members WHERE participant_id=f.away_id)=1
    AND EXISTS(SELECT 1 FROM public.season_participants WHERE season_id=s.id AND participant_id=f.home_id)
    AND EXISTS(SELECT 1 FROM public.season_participants WHERE season_id=s.id AND participant_id=f.away_id)
    AND ((greatest(f.home_score,f.away_score)=(f.best_of+1)/2 AND least(f.home_score,f.away_score)>=0
        AND least(f.home_score,f.away_score)<(f.best_of+1)/2)
      OR (f.stage='regular' AND f.best_of=3 AND greatest(f.home_score,f.away_score)=1 AND least(f.home_score,f.away_score)=0))
), games AS (
  SELECT id,home_player AS player_id,away_player AS opponent,played_at,home_score AS frames,home_score>away_score AS won FROM league
  UNION ALL
  SELECT id,away_player,home_player,played_at,away_score,away_score>home_score FROM league
), runs AS (
  SELECT *,sum(CASE WHEN won THEN 0 ELSE 1 END) OVER
    (PARTITION BY player_id ORDER BY played_at,id ROWS UNBOUNDED PRECEDING) AS loss_group FROM games
), streaks AS (
  SELECT player_id FROM runs WHERE won GROUP BY player_id,loss_group HAVING count(*)>=5
), frames AS (
  SELECT player_id,frames FROM games
  UNION ALL
  SELECT side.player_id,side.frames FROM public.casual_results r
  CROSS JOIN LATERAL (VALUES (r.home_player_id,r.home_score),(r.home_partner_id,r.home_score),
    (r.away_player_id,r.away_score),(r.away_partner_id,r.away_score)) side(player_id,frames)
  WHERE r.status='confirmed' AND side.player_id IS NOT NULL
    AND greatest(r.home_score,r.away_score)=(r.best_of+1)/2
    AND least(r.home_score,r.away_score)>=0 AND least(r.home_score,r.away_score)<(r.best_of+1)/2
), champions AS (
  SELECT CASE WHEN home_score>away_score THEN home_player ELSE away_player END AS player_id,title_at,start_date,season_id
  FROM league WHERE stage='final' AND season_status='complete'
    AND champion_id=CASE WHEN home_score>away_score THEN home_id ELSE away_id END
), giants AS (
  SELECT g.player_id FROM games g
  JOIN LATERAL (SELECT c.player_id FROM champions c WHERE c.title_at<g.played_at
    ORDER BY c.title_at DESC,c.start_date DESC,c.season_id LIMIT 1) title ON title.player_id=g.opponent
  WHERE g.won
), targets AS (
  SELECT player_id,'century_club'::text AS badge_key FROM frames GROUP BY player_id HAVING sum(frames)>=100
  UNION
  SELECT player_id,'unbeaten_five' FROM streaks
  UNION
  SELECT player_id,'giant_killer' FROM giants
)
INSERT INTO public.badge_awards(player_id,badge_key,source,status,history)
SELECT t.player_id,t.badge_key,'automatic','confirmed',
  jsonb_build_array(jsonb_build_object('action','granted','actorId',NULL,'at',now(),'reason','Historical achievement backfill.'))
FROM targets t
WHERE NOT EXISTS (SELECT 1 FROM public.badge_awards b
  WHERE b.player_id=t.player_id AND b.badge_key=t.badge_key AND b.source='manual')
ON CONFLICT DO NOTHING;
COMMIT;
