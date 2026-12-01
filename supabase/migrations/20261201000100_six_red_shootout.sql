BEGIN;
CREATE TABLE public.shootout_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  elapsed_cs integer NOT NULL CHECK (elapsed_cs BETWEEN 1 AND 360000),
  fouls integer NOT NULL CHECK (fouls BETWEEN 0 AND 100),
  total_cs integer GENERATED ALWAYS AS (elapsed_cs + fouls * 500) STORED,
  played_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','void')),
  history jsonb NOT NULL CHECK (jsonb_typeof(history)='array' AND jsonb_array_length(history)>0)
);
CREATE INDEX shootout_personal_best_idx ON public.shootout_attempts(player_id,total_cs,created_at,id)
  WHERE status='recorded';
ALTER TABLE public.shootout_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.shootout_attempts FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.shootout_attempts TO service_role;
COMMENT ON TABLE public.shootout_attempts IS
  'Server-authorized six-red clearances in hundredths of a second. Five seconds per foul. Soft-void mistakes with an audit reason; tied personal bests share the current leader badge.';
COMMIT;
