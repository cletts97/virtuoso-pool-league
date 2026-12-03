BEGIN;
ALTER TABLE public.shootout_attempts
  ADD COLUMN partner_id uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  ADD CONSTRAINT shootout_distinct_players CHECK (partner_id IS NULL OR partner_id <> player_id);

-- Canonical IDs make A+B the same partnership as B+A. Existing attempts stay singles.
CREATE INDEX shootout_partnership_best_idx ON public.shootout_attempts (
  (least(player_id, coalesce(partner_id, player_id))),
  (greatest(player_id, coalesce(partner_id, player_id))),
  total_cs, created_at, id
) WHERE status='recorded';
DROP INDEX public.shootout_personal_best_idx;
COMMENT ON TABLE public.shootout_attempts IS
  'Server-authorized singles/doubles six-red clearances. Five seconds per foul. Best per individual or unordered pair; both leading partners hold the moving badge. Soft-void with audit history.';
COMMIT;
