# 6 Red Shootout

Open **6 Red Shootout** in the navigation. Active signed-in users can submit their own completed singles or doubles six-red clearance, even without league membership. For doubles, select your partner. Enter the stopwatch time in seconds (up to two decimal places), the foul count, and the date played. Each foul adds five seconds, including fouls after the final red is potted. The page links to the [AEBF guidance](https://aebf.asn.au/6-red-rules-and-guide/) and explains the rack, timing and moving-ball rules.

The all-time leaderboard shows each player's or partnership's best adjusted time, always to two decimal places. Exact ties share a rank and the current **6 Red leader** badge; both members of a leading pair receive it. The SVG uses a side-profile revolver above six red balls. The active design is `public/badges/shootout_leader-v2.svg`; the original `shootout_leader.svg` is retained as a backup. The new filename avoids serving the old browser-cached design. This badge follows the leaderboard automatically, rather than becoming a permanent season award or an administrator-granted badge. It appears with the other achievements on player profiles and in standings.

Times are self-recorded and appear immediately. Players can withdraw their own mistakes, including shared attempts submitted by their partner; administrators can withdraw any invalid attempt. Withdrawal requires a reason and explicit confirmation, retains the original time and audit history, and recalculates the best and leader badge. Submit a replacement to correct an error. Only participating players and administrators see the full attempt history; visitors see best summaries. Existing league/casual results and approval rules are unchanged.

## Rollout

1. Apply `supabase/migrations/20261201000100_six_red_shootout.sql` through your normal migration workflow or Supabase SQL Editor.
2. Deploy the API and frontend together using the existing workflow.

The migration creates one server-only, RLS-protected table and a personal-best index. Times use integer hundredths of a second, with a database-generated adjusted time. No environment variables, Cron jobs, external services or additional dependencies are required. Until the migration is applied, the API reports the feature unavailable and disables submissions.

### Doubles update

Apply `supabase/migrations/20261203000100_shootout_doubles.sql` in Supabase SQL Editor (or your normal migration workflow), after the original shootout migration. Then deploy the API and frontend together. This change has not been applied to the hosted database automatically.

Choose **Doubles** in the submission form and select an active partner. The submitter is always one of the players. Singles and doubles share the existing leaderboard, with one best per individual and one per unordered partnership: A+B and B+A count as the same pair. An individual can appear both alone and with different partners. Existing attempts stay singles; no times or history are rewritten.

Both players in a leading pair receive the moving leader badge. Ties share it, with only one badge per account even when several of their entries lead. Either partner can see and withdraw shared attempts, with the existing reason/confirmation/audit requirements; administrators retain access. Public views and TV show both names and best summaries only. Withdrawal recalculates the partnership best and badge holders.

The migration stores an optional partner profile, forbids self-partnerships, and replaces the best-time index with one keyed by canonical player pairs. It retains the existing RLS and service-only grants. Before this migration is applied, the updated API continues serving singles and disables doubles submissions. The public cache uses the same pair-best projection and detects migration availability without extra polling.

## TV and database traffic

The TV retains its existing visible 30-second refresh, hidden-tab pause and server snapshot cache. There is no shootout-specific request, poll, timer or subscription. Page rotation uses the local clock.

The existing database fingerprint query now includes the shootout's personal-best projection. Unchanged polls transfer only the small fingerprint and reuse the cached state. Slower attempts and private audit changes that leave personal bests unchanged do not invalidate the public cache. A new best, tie or withdrawal of a best refreshes the public data at the next normal poll.

Public database reads return one best row per player or partnership, never the full attempt/audit history. The TV receives only player names, IDs, position and adjusted time. Badge artwork is hosted with the app's other static SVGs in Azure and uses their existing browser cache; it is not fetched from Supabase.

The TV places the mini leaderboard beside a single booking tile containing the current reservation/countdown and the next reservation below it. Standings, recent results, fixtures, QR code and rules remain visible. Longer shootout leaderboards rotate locally, with shared ranks preserved.
