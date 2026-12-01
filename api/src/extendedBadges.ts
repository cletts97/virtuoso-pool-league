// Reuse the existing capability/fingerprint query; no additional TV round trip.
export const extendedBadgesAvailableSql = `EXISTS (SELECT 1 FROM pg_constraint
  WHERE conrelid=to_regclass('public.badge_awards') AND conname='badge_awards_extended_types')`;
