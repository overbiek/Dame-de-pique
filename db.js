// ── Accounts database ────────────────────────────────────────────
// A small, self-contained Postgres layer for real (cross-device) player
// accounts. Everything else in this project (rooms, games, AI) stays
// exactly as it was — this module is only ever consulted for signup,
// login, session resume, and profile updates.
//
// Requires a DATABASE_URL environment variable (Railway's Postgres plugin
// provides this automatically once connected to the app service). If
// it's not set, server.js simply disables the account system and the
// game keeps working as guest-only, per its existing behavior.

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Railway's private network connection (the normal case, when the
  // Postgres plugin and this app share a project) doesn't need SSL.
  // If you're connecting to a Postgres instance that requires it (e.g.
  // an external/public connection string), set PGSSL=true.
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  keepAlive: true,
});

pool.on('error', err => {
  // A dropped idle connection shouldn't take the whole process down.
  console.error('Unexpected Postgres pool error:', err.message);
});

// New ranked players start in the MIDDLE of Novice, not at the old
// Player/Gold boundary. RANK_TABLE (server.js) has Novice spanning 0-499
// across its three divisions (0 / 167 / 334) with Apprentice starting at
// 500, so the tier's mid-point is 250 — which lands in Novice II either
// way you read "middle of Novice" (the tier's own midpoint, or its middle
// division). Placement games are worth DOUBLE (see applyRankedMmr), which
// is what gets a genuinely skilled new player out of Novice quickly
// rather than grinding up from the bottom at the normal per-game rate.
const RANKED_STARTING_MMR = 250;

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      username_lower TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      nickname TEXT NOT NULL,
      avatar TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS sessions_account_id_idx ON sessions(account_id);`);

  // ── Password recovery ──
  // Nullable + a partial unique index, same pattern as friend_code below:
  // existing accounts predate this column and stay NULL (and therefore
  // can't request a reset) until they add one from Profile. Stored
  // already-lowercased by the caller (setAccountEmail), same convention
  // as username_lower — case-insensitive lookup with no separate column
  // needed since email has no display-case reason to differ from stored.
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email TEXT;`);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_idx
       ON accounts(email) WHERE email IS NOT NULL;`
  );
  // Only the HASH of the reset token is stored — same reason password_hash
  // isn't the password. Unlike password_hash this doesn't need bcrypt's
  // slow hashing: the token is 32 random bytes (256 bits of entropy, not a
  // human-chosen secret), so a fast sha256 is enough and keeps reset
  // requests cheap. expires_at is enforced in the query, not a cron job —
  // an expired row is just never returned as valid and gets cleaned up
  // opportunistically (see createPasswordReset).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_resets (
      token_hash TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS password_resets_account_id_idx ON password_resets(account_id);`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS stats (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      games_played INTEGER NOT NULL DEFAULT 0,
      games_finished INTEGER NOT NULL DEFAULT 0,
      best_trick INTEGER,
      worst_trick INTEGER,
      best_round INTEGER,
      worst_round INTEGER,
      best_game INTEGER,
      worst_game INTEGER,
      moons_total INTEGER NOT NULL DEFAULT 0,
      moons_best_game INTEGER NOT NULL DEFAULT 0,
      queen_spades_taken INTEGER NOT NULL DEFAULT 0,
      points_total INTEGER NOT NULL DEFAULT 0,
      ended_positive INTEGER NOT NULL DEFAULT 0,
      ended_negative INTEGER NOT NULL DEFAULT 0,
      win_streak_current INTEGER NOT NULL DEFAULT 0,
      win_streak_best INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Older deployments may already have a stats table from before these
  // columns existed — add them if missing so upgrading doesn't require
  // a manual migration.
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS best_round INTEGER;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS worst_round INTEGER;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS queen_spades_taken INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS points_total INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS ended_positive INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS ended_negative INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS win_streak_current INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS win_streak_best INTEGER NOT NULL DEFAULT 0;`);
  // `stats.mmr`/`stats.placement_games_played` (added when ranked first
  // shipped) are superseded by the dedicated `ranked_stats` table below —
  // left in place as inert legacy columns rather than dropped, but nothing
  // reads or writes them anymore.
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS mmr INTEGER NOT NULL DEFAULT 1000;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS placement_games_played INTEGER NOT NULL DEFAULT 0;`);

  // ── Blitz (4- and 8-round casual games) ──
  // Only GAME-level figures need separating: a 4-round final score simply
  // isn't comparable with a 16-round one, so blending them would quietly
  // wreck "best game" and "average points". Per-trick and per-round
  // records are match-length-agnostic and stay in the shared columns
  // above. These live on `stats` rather than in their own table because
  // Blitz is a variant of casual, not a separate ladder like ranked.
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS blitz_games_played INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS blitz_games_finished INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS blitz_points_total INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS blitz_best_game INTEGER;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS blitz_worst_game INTEGER;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS blitz_moons_total INTEGER NOT NULL DEFAULT 0;`);

  // ── Casual games finished, broken down by match length ──
  // Independent of games_finished/blitz_games_finished above (which count
  // an early-end vote too, per recordGameFinishedForAll's own "a
  // statistic about an abandoned game is still true" reasoning) — these
  // four count ONLY a naturally-finished game, on request, so a length
  // bucket can't be inflated by four players voting out early. Written by
  // recordCasualLengthFinished, gated on `natural` at its one call site.
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS games_finished_4 INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS games_finished_8 INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS games_finished_12 INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE stats ADD COLUMN IF NOT EXISTS games_finished_16 INTEGER NOT NULL DEFAULT 0;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ranked_stats (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      mmr INTEGER NOT NULL DEFAULT ${RANKED_STARTING_MMR},
      placement_games_played INTEGER NOT NULL DEFAULT 0,
      mmr_highest INTEGER NOT NULL DEFAULT ${RANKED_STARTING_MMR},
      mmr_lowest INTEGER NOT NULL DEFAULT ${RANKED_STARTING_MMR},
      games_played INTEGER NOT NULL DEFAULT 0,
      games_finished INTEGER NOT NULL DEFAULT 0,
      points_total INTEGER NOT NULL DEFAULT 0,
      worst_trick INTEGER,
      best_round INTEGER,
      worst_round INTEGER,
      best_game INTEGER,
      worst_game INTEGER,
      moons_total INTEGER NOT NULL DEFAULT 0,
      moons_best_game INTEGER NOT NULL DEFAULT 0,
      queen_spades_taken INTEGER NOT NULL DEFAULT 0,
      ended_positive INTEGER NOT NULL DEFAULT 0,
      ended_negative INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE ranked_stats ADD COLUMN IF NOT EXISTS games_finished INTEGER NOT NULL DEFAULT 0;`);
  // One-time carry-over of any MMR already earned back when ranked shared
  // the casual `stats` table — safe to run on every boot, ON CONFLICT DO
  // NOTHING makes it a no-op once an account has its own ranked_stats row.
  await pool.query(`
    INSERT INTO ranked_stats (account_id, mmr, placement_games_played, mmr_highest, mmr_lowest)
    SELECT account_id, mmr, placement_games_played, mmr, mmr
    FROM stats
    WHERE mmr <> 1000 OR placement_games_played <> 0
    ON CONFLICT (account_id) DO NOTHING;
  `);

  // ── Daily Challenge ──
  // One row per account per UTC day. The UNIQUE constraint is the real
  // "one attempt per day" enforcement — the server's pre-check before
  // dealing a hand is only there to give a friendly refusal.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_challenge_scores (
      id SERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      challenge_date DATE NOT NULL,
      score INTEGER NOT NULL,
      tricks_won INTEGER,
      shot_moon BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (account_id, challenge_date)
    );
  `);
  // Both the leaderboard slice and the "where do I stand" query are
  // (challenge_date, score DESC) — one index covers them at any realistic
  // scale, no separate ranking job needed.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS daily_scores_date_score_idx
       ON daily_challenge_scores(challenge_date, score DESC);`
  );
  // A companion table rather than new columns on `accounts` — streak state
  // is gameplay data, and accounts stays purely identity.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_stats (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      streak INTEGER NOT NULL DEFAULT 0,
      best_streak INTEGER NOT NULL DEFAULT 0,
      days_played INTEGER NOT NULL DEFAULT 0,
      last_played DATE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // ── Credits ──────────────────────────────────────────────────
  // A SECOND progression track, deliberately parallel to MMR: credits
  // measure engagement, never skill, and nothing here may ever be read
  // by matchmaking or rank derivation.
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS credit_balance INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS lifetime_credits_earned INTEGER NOT NULL DEFAULT 0;`);
  // Gates ALL casual credit earning to once a day (not just AI games).
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_casual_credit_date DATE;`);
  // Which game claimed the day. Without this the claim is atomic but NOT
  // idempotent: a grant that fails after the claim succeeds would, on
  // trackStat's retry, find the day already taken and silently pay
  // nothing. Storing the reference lets the same game re-claim while a
  // different game on the same day is still refused.
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_casual_credit_ref TEXT;`);
  // The ledger. UNIQUE (account_id, type, reference_id) is what makes a
  // grant SAFE TO RETRY: trackStat re-runs a failed write up to 3 times,
  // and without that constraint a partial failure would pay twice. Every
  // grant is ON CONFLICT DO NOTHING and only moves the balance when a row
  // was actually inserted — same reasoning as recordDailyScore.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credit_transactions (
      id SERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      amount INTEGER NOT NULL,
      type TEXT NOT NULL,
      reference_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (account_id, type, reference_id)
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_credit_tx_account ON credit_transactions (account_id, created_at DESC);`);
  // Bought cosmetics. This is the ONE piece of cosmetic state that is
  // stored rather than derived — see the note on getPurchases below.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS player_purchases (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      price_paid INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id, item_id)
    );
  `);

  // ── Friends ──
  // A permanent, shareable code per account rather than username search —
  // no public directory to search or moderate, add a friend by entering
  // a code someone gave you directly. Nullable + a partial unique index
  // (not UNIQUE on the column) so existing accounts from before this
  // shipped don't collide on NULL while they wait to be assigned one
  // lazily on next visit to the Friends tab (getOrCreateFriendCode).
  await pool.query(`ALTER TABLE accounts ADD COLUMN IF NOT EXISTS friend_code TEXT;`);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS accounts_friend_code_idx
       ON accounts(friend_code) WHERE friend_code IS NOT NULL;`
  );
  // Friendship is symmetric, stored as both directions rather than one
  // canonical row — doubles the storage (trivial at this scale) in
  // exchange for every query being a plain "WHERE account_id = $1", no
  // OR-of-both-columns anywhere.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS friendships (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      friend_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id, friend_id)
    );
  `);
  // Unlike friendships, a request has a direction — one row per pending
  // ask, deleted on accept/decline/cancel rather than flipped to a
  // status column, since a resolved request has nothing left worth
  // keeping around.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS friend_requests (
      from_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      to_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (from_id, to_id)
    );
  `);

  // ── Achievements ──
  // A THIRD, mode-agnostic counter table, deliberately not new columns on
  // `stats` or `ranked_stats`. Those two are strictly separated pipelines
  // (casual writes never touch ranked and vice versa), and an achievement
  // like "win 25 games" is meant to count every game you play in any
  // mode — folding it into either table would either break that
  // separation or need the same counter kept in two places and summed at
  // read time. Nothing in here is displayed as a statistic; it exists
  // only to be compared against ACHIEVEMENTS' thresholds in server.js.
  //
  // Deliberately NOT stored here: a "peak MMR" counter. `ranked_stats`
  // already tracks mmr_highest, and the brief for this system is explicit
  // that rank must never be computed or duplicated a second time — the
  // High Roller achievement reads that column directly (see
  // getAchievementStats' LEFT JOIN).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS achievement_stats (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      games_completed INTEGER NOT NULL DEFAULT 0,
      games_completed_full INTEGER NOT NULL DEFAULT 0,
      games_won INTEGER NOT NULL DEFAULT 0,
      games_won_positive INTEGER NOT NULL DEFAULT 0,
      ranked_games_won INTEGER NOT NULL DEFAULT 0,
      queens_taken INTEGER NOT NULL DEFAULT 0,
      moons_total INTEGER NOT NULL DEFAULT 0,
      four_suit_games INTEGER NOT NULL DEFAULT 0,
      dealer_rounds INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // Added after achievement_stats first shipped. All seven are written
  // ONLY from recordAchievementGame, i.e. only when a game actually
  // finishes — the "achievements never bank from an abandoned game" rule.
  // best_/worst_ default to 0 rather than NULL, which is safe for every
  // threshold that reads them (>= +61 / >= +250 / <= -60 / <= -240): a
  // player who has never gone positive keeps best_* at 0 and simply
  // hasn't earned it.
  for (const col of [
    'slams INTEGER NOT NULL DEFAULT 0',
    'clean_rounds INTEGER NOT NULL DEFAULT 0',
    'queenless_games INTEGER NOT NULL DEFAULT 0',
    'best_round INTEGER NOT NULL DEFAULT 0',
    'worst_round INTEGER NOT NULL DEFAULT 0',
    'best_game INTEGER NOT NULL DEFAULT 0',
    'worst_game INTEGER NOT NULL DEFAULT 0',
  ]) {
    await pool.query(`ALTER TABLE achievement_stats ADD COLUMN IF NOT EXISTS ${col};`);
  }

  // ── Steady Hand (ach_steady_hand) ──
  // One boolean per casual match length (4/8/12/16 rounds), not a plain
  // counter: each length may only ever contribute ONE step to the ladder,
  // however many times it's re-achieved, and the order they're earned in
  // doesn't matter — a counter alone can't express "at most once per
  // length" or dedupe repeats, but four independent flags do for free.
  // getAchievementStats sums however many are TRUE into cleanLengthCount,
  // which is what ACHIEVEMENTS' tiers:[1,2,3,4] actually compares against.
  for (const col of [
    'clean_length_4 BOOLEAN NOT NULL DEFAULT FALSE',
    'clean_length_8 BOOLEAN NOT NULL DEFAULT FALSE',
    'clean_length_12 BOOLEAN NOT NULL DEFAULT FALSE',
    'clean_length_16 BOOLEAN NOT NULL DEFAULT FALSE',
  ]) {
    await pool.query(`ALTER TABLE achievement_stats ADD COLUMN IF NOT EXISTS ${col};`);
  }

  // ── Equipped cosmetics ──
  // One row per account holding only what's CURRENTLY equipped. What's
  // *unlocked* is never stored: it's always re-derived from
  // achievement_stats against the thresholds in server.js, so retuning a
  // threshold can't leave stale unlock rows behind, and there's no way
  // for the two to disagree. The columns are plain TEXT holding cosmetic
  // IDs from server.js's COSMETICS registry; an ID that no longer exists
  // (or is no longer unlocked) is filtered out on read rather than
  // migrated, so removing a cosmetic is safe.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS player_cosmetics (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      scene TEXT,
      card_front TEXT,
      crest TEXT,
      title TEXT,
      seen_achievements TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Added after the table first shipped. NULL is meaningful here rather
  // than a missing value: it means "follow my rank automatically", which
  // is what filterEquipped resolves to the highest unlocked set.
  await pool.query(`ALTER TABLE player_cosmetics ADD COLUMN IF NOT EXISTS rank_set TEXT;`);
  // Second crest slot, same story: added after the table first shipped,
  // same validation and NULL-means-unequipped convention as `crest`.
  await pool.query(`ALTER TABLE player_cosmetics ADD COLUMN IF NOT EXISTS crest2 TEXT;`);
  // Table theme, promoted from a pure client-side localStorage preference
  // into a real shop-gated cosmetic — same NULL-means-"use the default"
  // convention as rank_set, resolved by filterEquipped to theme_obsidienne.
  await pool.query(`ALTER TABLE player_cosmetics ADD COLUMN IF NOT EXISTS table_theme TEXT;`);
  // The song played in Casual and Ranked games (a COSMETICS.music id).
  await pool.query(`ALTER TABLE player_cosmetics ADD COLUMN IF NOT EXISTS music TEXT;`);

  // ── Campaign Mode ("The Hundred Tables") ────────────────────────
  // A THIRD, separate progression track from ranked MMR and casual/daily
  // credits — a one-row-per-account state table, same shape as
  // daily_stats above. highest_unlocked_level cannot be re-derived from
  // anything else (unlike cosmetic unlocks, which are recomputed fresh
  // from achievement_stats every read), so it has to be its own stored
  // column. attempts_current/attempts_last_refill_at are a leaky-bucket
  // pair read at query time exactly like daily_stats' streak liveness —
  // no cron job refills them, the getter computes what should have
  // accrued since last_refill_at. story_cues_seen follows the
  // seen_achievements precedent above: a comma-joined TEXT list, not
  // jsonb, since it's never queried by element either.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS campaign_progress (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      highest_unlocked_level INTEGER NOT NULL DEFAULT 1,
      -- Starts full. Must track CAMPAIGN_MAX_ATTEMPTS in server.js — this
      -- is only the DEFAULT for a brand-new row, not read elsewhere as
      -- the cap; getCampaignState/consumeCampaignAttempt both take the
      -- real max as a parameter from server.js every call. (The pool may
      -- legitimately sit ABOVE the cap after a Shop purchase, so reads do
      -- not clamp it down — see attemptsNow.)
      attempts_current INTEGER NOT NULL DEFAULT 15,
      attempts_last_refill_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      story_cues_seen TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Account-wide campaign totals, mirroring the shared achievement_stats
  // pattern (best_hand/worst_hand are GREATEST/LEAST records, moons_total/
  // queen_spades_taken are plain counters) but scoped to campaign play
  // only — achievement_stats' own moon/queen counters are deliberately
  // mode-agnostic (see its own note), so they can't answer "how many of
  // these happened IN campaign" on their own. Written from
  // recordCampaignHandStats, called once per level from
  // submitCampaignLevelResult under that function's existing one-shot
  // guard — same safe-under-retry reasoning as times_played above.
  // A campaign hand in progress, so it survives a redeploy/restart (rooms live in memory only). One row per
  // player token (seat 0's token), written on every state change and deleted when the hand ends or the player
  // leaves. `state` is the whole room serialised by server.js (a TEXT blob, never queried by field). `epoch`
  // fences two server instances during a deploy overlap: a restore bumps it, and an older instance's later
  // writes are refused (see saveCampaignSnapshot). Cascades with the account like every per-account table.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS campaign_room_snapshots (
      token TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE campaign_progress ADD COLUMN IF NOT EXISTS moons_total INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE campaign_progress ADD COLUMN IF NOT EXISTS queen_spades_taken INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE campaign_progress ADD COLUMN IF NOT EXISTS best_hand INTEGER;`);
  await pool.query(`ALTER TABLE campaign_progress ADD COLUMN IF NOT EXISTS worst_hand INTEGER;`);
  // Daily Challenge podium payouts. One row per (account, day) that
  // placed 1st-3rd; `notified` is the "show them the message" flag, flipped
  // once the client has displayed it. daily_rewards_settled records which
  // days have been paid at all, so the settle job is cheap to re-run.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_rewards (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      challenge_date DATE NOT NULL,
      place INTEGER NOT NULL,
      credits INTEGER NOT NULL,
      notified BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id, challenge_date)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_rewards_settled (
      challenge_date DATE PRIMARY KEY,
      settled_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Per-level best result. times_played is a plain additive counter safe
  // under trackStat's retries because the CALLER (submitCampaignLevelResult
  // in server.js) guards with an in-memory one-shot flag before ever
  // invoking the write — trackStat's 3 retries are for transient DB
  // failures of that one logical call, not for de-duplicating the event
  // itself, same reasoning as every other trackStat-wrapped write here.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS campaign_level_results (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      level_id INTEGER NOT NULL,
      best_score INTEGER NOT NULL DEFAULT 0,
      cleared BOOLEAN NOT NULL DEFAULT FALSE,
      gold BOOLEAN NOT NULL DEFAULT FALSE,
      times_played INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (account_id, level_id)
    );
  `);
  // The table's own "mission figure", for objectives that are not about the score: the champion's winning margin at a
  // Keeper's Table (beatChampion), tricks won (trickCount). NULL for every other level, which keep showing best_score.
  await pool.query(`ALTER TABLE campaign_level_results ADD COLUMN IF NOT EXISTS best_metric INTEGER`);

  // ── One-time migrations ──────────────────────────────────────
  // Runs LAST and in its own try/catch on purpose: a failure here must never
  // stop the rest of the schema from being created above, and must never
  // take the server down. Everything inside is one transaction, so the
  // "already ran" marker and the work it stands for commit together — if
  // the work fails, the marker rolls back and the next boot retries.
  await runOneTimeMigrations();
}

// The seven original House Regular avatars used to be free for everyone.
// They are now earned by beating their campaign boss (then bought for 500).
// Every account that exists at the moment this first runs keeps them, as
// ordinary purchase rows (price paid 0) — owned forever, exactly like a
// bought item, so no later rule change can take them away. Accounts created
// after this ran get nothing here and have to earn them.
// The marker is what stops later boots from handing them to NEW accounts:
// without it this INSERT would re-run on every start.
const LEGACY_FREE_AVATARS = ['regular_charmer', 'regular_sharp', 'regular_optimist', 'regular_jester',
                             'regular_scholar', 'regular_wildcard', 'regular_closer'];
async function runOneTimeMigrations() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_migrations (
        name TEXT PRIMARY KEY,
        ran_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await client.query('BEGIN');
    const mark = await client.query(
      `INSERT INTO app_migrations (name) VALUES ('grandfather_house_regular_avatars_v1')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (mark.rows.length) {
      const res = await client.query(
        `INSERT INTO player_purchases (account_id, item_id, price_paid)
         SELECT a.id, v.item_id, 0
         FROM accounts a CROSS JOIN (SELECT unnest($1::text[]) AS item_id) v
         ON CONFLICT (account_id, item_id) DO NOTHING`,
        [LEGACY_FREE_AVATARS]
      );
      console.log(`Migration: kept the original House Regular avatars for existing accounts (${res.rowCount} rows)`);
    }

    // Ranked reset (owner's call, after the 2026-08-18..2026-10-28 bug that silently dropped every
    // ranked result - see applyRankedMmr): everyone starts equal again. Only the RATING fields are
    // touched (mmr, placement games, peak and lowest); ranked game statistics are history and stay.
    // Peak is reset too, so rank frames/titles and the Climbing the Ranks rungs (all derived from
    // mmr_highest on read) are earned again. The previous values are copied to ranked_rating_backup_v1
    // first, in the same transaction, so this can be undone by hand. Runs once (marker below).
    const reset = await client.query(
      `INSERT INTO app_migrations (name) VALUES ('reset_ranked_rating_v1')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (reset.rows.length) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ranked_rating_backup_v1 AS
        SELECT account_id, mmr, placement_games_played, mmr_highest, mmr_lowest, now() AS backed_up_at
        FROM ranked_stats`);
      const res = await client.query(
        `UPDATE ranked_stats
            SET mmr = $1::int, placement_games_played = 0,
                mmr_highest = $1::int, mmr_lowest = $1::int, updated_at = now()`,
        [RANKED_STARTING_MMR]
      );
      console.log(`Migration: reset ranked rating for ${res.rowCount} accounts to ${RANKED_STARTING_MMR} (old values in ranked_rating_backup_v1)`);
    }

    // World Tour story reset (owner's call, 2026-11-01): every account sees the World Tour story again from the prologue.
    // Only the SEEN markers of the story scenes (ids starting with wt_) are removed from campaign_progress.story_cues_seen.
    // Table results, unlocks, credits and the other cue ids (Hundred Tables, wtx_* continent choices) are untouched.
    // The old lists are copied to wt_story_backup_v1 first, in the same transaction, so it can be undone by hand. Runs once.
    // (LIKE with ESCAPE '!' so the underscore is literal: 'wt!_%' matches wt_... but not wtx_... or wtc_...)
    const wtReset = await client.query(
      `INSERT INTO app_migrations (name) VALUES ('reset_wt_story_v1')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (wtReset.rows.length) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS wt_story_backup_v1 AS
        SELECT account_id, story_cues_seen, now() AS backed_up_at
        FROM campaign_progress
        WHERE story_cues_seen LIKE '%wt!_%' ESCAPE '!'`);
      const res = await client.query(
        `UPDATE campaign_progress
            SET story_cues_seen = NULLIF((
                  SELECT string_agg(x, ',')
                  FROM unnest(string_to_array(story_cues_seen, ',')) AS x
                  WHERE x <> '' AND x NOT LIKE 'wt!_%' ESCAPE '!'), '')
          WHERE story_cues_seen LIKE '%wt!_%' ESCAPE '!'`
      );
      console.log(`Migration: reset the World Tour story for ${res.rowCount} accounts (old lists in wt_story_backup_v1)`);
    }

    // Second World Tour story reset (owner's call, 2026-11-01): the first one was followed by the discovery that every scene played while the map was
    // open rendered UNDER the map (so nobody could see or finish them, and some got marked as seen anyway). Same filter, own marker and backup table.
    const wtReset2 = await client.query(
      `INSERT INTO app_migrations (name) VALUES ('reset_wt_story_v2')
       ON CONFLICT (name) DO NOTHING RETURNING name`
    );
    if (wtReset2.rows.length) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS wt_story_backup_v2 AS
        SELECT account_id, story_cues_seen, now() AS backed_up_at
        FROM campaign_progress
        WHERE story_cues_seen LIKE '%wt!_%' ESCAPE '!'`);
      const res2 = await client.query(
        `UPDATE campaign_progress
            SET story_cues_seen = NULLIF((
                  SELECT string_agg(x, ',')
                  FROM unnest(string_to_array(story_cues_seen, ',')) AS x
                  WHERE x <> '' AND x NOT LIKE 'wt!_%' ESCAPE '!'), '')
          WHERE story_cues_seen LIKE '%wt!_%' ESCAPE '!'`
      );
      console.log(`Migration: second World Tour story reset for ${res2.rowCount} accounts (old lists in wt_story_backup_v2)`);
    }
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('One-time migration failed (will retry next boot):', e.message);
  } finally {
    client.release();
  }
}

function toPublic(row) {
  if (!row) return null;
  // Despite the name, every caller sends this back down the OWNER's own
  // socket (signup/login/resumeSession/updateProfile) — never broadcast
  // to other players — so including email here is safe. It's what the
  // client uses to show "add an email" vs "change email" in Profile.
  return { id: row.id, username: row.username, nickname: row.nickname, avatar: row.avatar, email: row.email || null };
}

// The name other players see is one of a kind: no two accounts show the same one, and nobody can show another
// account's sign-in name (capitals ignored). The lock makes check-then-write safe when two people save at once.
// Names that were already shared before this rule are left alone until their owner picks a new one.
async function withNameLock(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(7312001)');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function nameTaken(client, name, accountId) {
  const { rows } = await client.query(
    `SELECT 1 FROM accounts
      WHERE id <> $2::int AND (lower(nickname) = lower($1::text) OR username_lower = lower($1::text)) LIMIT 1`,
    [name, accountId]
  );
  return rows.length > 0;
}

// null when the username is already in use, as a sign-in name or as somebody's shown name.
async function createAccount({ username, passwordHash, nickname, avatar }) {
  return withNameLock(async (client) => {
    if (await nameTaken(client, username, 0)) return null;
    const nick = await nameTaken(client, nickname, 0) ? username : nickname;
    const { rows } = await client.query(
      `INSERT INTO accounts (username, username_lower, password_hash, nickname, avatar)
       VALUES ($1, lower($1), $2, $3, $4) RETURNING *`,
      [username, passwordHash, nick, avatar]
    );
    return rows[0];
  });
}

async function findAccountByUsername(username) {
  const { rows } = await pool.query(`SELECT * FROM accounts WHERE username_lower = lower($1)`, [username]);
  return rows[0] || null;
}

async function findAccountById(id) {
  const { rows } = await pool.query(`SELECT * FROM accounts WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function createSession(accountId, token) {
  await pool.query(`INSERT INTO sessions (token, account_id) VALUES ($1, $2)`, [token, accountId]);
}

async function findAccountByToken(token) {
  const { rows } = await pool.query(
    `SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token = $1`,
    [token]
  );
  if (rows[0]) {
    // Best-effort — a failed "touch" shouldn't block the actual request.
    pool.query(`UPDATE sessions SET last_seen = now() WHERE token = $1`, [token]).catch(() => {});
  }
  return rows[0] || null;
}

async function deleteSession(token) {
  await pool.query(`DELETE FROM sessions WHERE token = $1`, [token]);
}

// null when `renamed` and the new name is taken. An unchanged name is never re-checked, so saving an avatar still
// works for someone whose old name is shared.
async function updateProfile(accountId, { nickname, avatar, renamed }) {
  const write = async (db) => {
    const { rows } = await db.query(
      `UPDATE accounts SET nickname = $2, avatar = $3 WHERE id = $1 RETURNING *`,
      [accountId, nickname, avatar]
    );
    return rows[0];
  };
  if (!renamed) return write(pool);
  return withNameLock(async (client) => await nameTaken(client, nickname, accountId) ? null : write(client));
}

// ── Password recovery ─────────────────────────────────────────
// Caller (server.js) lowercases before calling, same convention as
// username_lower — kept there rather than here so this file stays plain
// SQL wrappers with no normalization logic of its own.
async function setAccountEmail(accountId, email) {
  const { rows } = await pool.query(
    `UPDATE accounts SET email = $2 WHERE id = $1 RETURNING *`,
    [accountId, email]
  );
  return rows[0];
}

async function findAccountByEmail(email) {
  const { rows } = await pool.query(`SELECT * FROM accounts WHERE email = $1`, [email]);
  return rows[0] || null;
}

// One-hour window, same shape reasoning as sessions: short-lived, single
// use, tied to one account. Opportunistically sweeps this account's own
// expired/used rows on every new request rather than a separate cron —
// there's no scheduler in this process, and piggybacking on the one path
// that already touches this account's reset rows keeps the table from
// growing unbounded without adding new infrastructure.
async function createPasswordReset(accountId, tokenHash) {
  await pool.query(
    `DELETE FROM password_resets WHERE account_id = $1 AND (used_at IS NOT NULL OR expires_at < now())`,
    [accountId]
  );
  await pool.query(
    `INSERT INTO password_resets (token_hash, account_id, expires_at)
     VALUES ($1, $2, now() + interval '1 hour')`,
    [tokenHash, accountId]
  );
}

// Valid = exists, not expired, not already used. Everything the caller
// needs to decide is in this one query rather than three round trips.
async function findValidPasswordReset(tokenHash) {
  const { rows } = await pool.query(
    `SELECT * FROM password_resets
     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
    [tokenHash]
  );
  return rows[0] || null;
}

// A password change spends every open link of the account, not only the one that was used.
async function usePasswordResets(accountId) {
  await pool.query(`UPDATE password_resets SET used_at = now() WHERE account_id = $1 AND used_at IS NULL`, [accountId]);
}

async function updatePassword(accountId, passwordHash) {
  await pool.query(`UPDATE accounts SET password_hash = $2 WHERE id = $1`, [accountId, passwordHash]);
}

// Called after a successful reset so a stolen/guessed-old session can't
// keep riding — the same reason changing your password logs you out
// everywhere on most services. Deliberately NOT called on a normal
// updateProfile save; only a password change is security-sensitive enough
// to justify signing every device out.
// Permanently removes an account. Every table that references accounts(id)
// (sessions, stats, ranked/daily/achievement counters, credits, purchases,
// cosmetics, campaign progress, friendships and requests, password resets)
// is declared ON DELETE CASCADE, so deleting that row erases them all —
// keep new tables on that same rule or deletion silently leaves data behind.
// The one-time migrations' undo copies have no foreign key, so they are cleared by hand; add any new one here.
const ACCOUNT_BACKUP_TABLES = ['ranked_rating_backup_v1', 'wt_story_backup_v1', 'wt_story_backup_v2'];
async function deleteAccount(accountId) {
  for (const t of ACCOUNT_BACKUP_TABLES) {
    try { await pool.query(`DELETE FROM ${t} WHERE account_id = $1`, [accountId]); }
    catch (e) { if (e.code !== '42P01') throw e; }   // 42P01 = no such table (that migration never ran here)
  }
  const r = await pool.query(`DELETE FROM accounts WHERE id = $1`, [accountId]);
  return r.rowCount === 1;
}

async function deleteSessionsForAccount(accountId) {
  await pool.query(`DELETE FROM sessions WHERE account_id = $1`, [accountId]);
}

// ── Friends ────────────────────────────────────────────────────
// No confusing chars — same alphabet makeCode() uses for room codes in
// server.js, kept independent here since db.js has no access to that
// module's helpers and shouldn't need it for one constant.
const FRIEND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomFriendCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += FRIEND_CODE_ALPHABET[Math.floor(Math.random() * FRIEND_CODE_ALPHABET.length)];
  return out;
}

// Lazy assignment rather than at signup: every account gets one the first
// time it's actually needed (visiting the Friends tab), which also means
// accounts created before this shipped pick one up automatically instead
// of needing a migration pass. The UPDATE ... WHERE friend_code IS NULL
// is the real safety net against a concurrent double-assignment (two tabs
// open at once); the retry loop only exists for the astronomically rare
// case of the random code itself colliding with someone else's.
async function getOrCreateFriendCode(accountId) {
  const { rows } = await pool.query(`SELECT friend_code FROM accounts WHERE id = $1`, [accountId]);
  if (rows[0] && rows[0].friend_code) return rows[0].friend_code;
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = randomFriendCode();
    try {
      const { rows: updated } = await pool.query(
        `UPDATE accounts SET friend_code = $2 WHERE id = $1 AND friend_code IS NULL RETURNING friend_code`,
        [accountId, code]
      );
      if (updated[0]) return updated[0].friend_code;
      const { rows: recheck } = await pool.query(`SELECT friend_code FROM accounts WHERE id = $1`, [accountId]);
      if (recheck[0] && recheck[0].friend_code) return recheck[0].friend_code;
    } catch (e) {
      if (e.code !== '23505') throw e; // unique_violation on the code itself — try another
    }
  }
  throw new Error('Could not generate a unique friend code');
}

async function findAccountByFriendCode(code) {
  const { rows } = await pool.query(
    `SELECT * FROM accounts WHERE friend_code = $1`,
    [String(code || '').trim().toUpperCase()]
  );
  return rows[0] || null;
}

async function addFriend(accountId, friendId) {
  if (accountId === friendId) return;
  await pool.query(
    `INSERT INTO friendships (account_id, friend_id) VALUES ($1,$2),($2,$1)
     ON CONFLICT DO NOTHING`,
    [accountId, friendId]
  );
}

async function removeFriend(accountId, friendId) {
  await pool.query(
    `DELETE FROM friendships WHERE (account_id = $1 AND friend_id = $2) OR (account_id = $2 AND friend_id = $1)`,
    [accountId, friendId]
  );
}

async function areFriends(accountId, friendId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM friendships WHERE account_id = $1 AND friend_id = $2`,
    [accountId, friendId]
  );
  return rows.length > 0;
}

async function getFriends(accountId) {
  const { rows } = await pool.query(
    `SELECT a.id, a.nickname, a.avatar
     FROM friendships f JOIN accounts a ON a.id = f.friend_id
     WHERE f.account_id = $1
     ORDER BY a.nickname ASC`,
    [accountId]
  );
  return rows.map(r => ({ id: r.id, nickname: r.nickname, avatar: r.avatar }));
}

// ── Friend requests ──
// accepterId/declinerId/cancelerId are always the CALLER — the account
// whose token the socket handler already resolved — so every one of
// these takes "me, them" in that order, never a bare (from,to) pair a
// caller could get backwards.
async function acceptFriendRequest(accepterId, requesterId) {
  await pool.query(
    `DELETE FROM friend_requests WHERE from_id = $1 AND to_id = $2`,
    [requesterId, accepterId]
  );
  await addFriend(accepterId, requesterId);
}

async function declineFriendRequest(declinerId, requesterId) {
  await pool.query(
    `DELETE FROM friend_requests WHERE from_id = $1 AND to_id = $2`,
    [requesterId, declinerId]
  );
}

async function cancelFriendRequest(cancelerId, targetId) {
  await pool.query(
    `DELETE FROM friend_requests WHERE from_id = $1 AND to_id = $2`,
    [cancelerId, targetId]
  );
}

// If the target already sent ME a request, this completes it as a mutual
// accept instead of leaving two pending rows pointed at each other —
// same instant-result feel as addFriendByCode, just discovered from the
// profile card instead of a typed code.
async function sendFriendRequest(fromId, toId) {
  if (fromId === toId) return { ok: false, reason: 'self' };
  if (await areFriends(fromId, toId)) return { ok: false, reason: 'friends' };
  const { rows: reverse } = await pool.query(
    `SELECT 1 FROM friend_requests WHERE from_id = $1 AND to_id = $2`,
    [toId, fromId]
  );
  if (reverse.length) {
    await acceptFriendRequest(fromId, toId);
    return { ok: true, autoAccepted: true };
  }
  await pool.query(
    `INSERT INTO friend_requests (from_id, to_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [fromId, toId]
  );
  return { ok: true, autoAccepted: false };
}

async function getIncomingFriendRequests(accountId) {
  const { rows } = await pool.query(
    `SELECT a.id, a.nickname, a.avatar
     FROM friend_requests r JOIN accounts a ON a.id = r.from_id
     WHERE r.to_id = $1
     ORDER BY r.created_at DESC`,
    [accountId]
  );
  return rows.map(r => ({ id: r.id, nickname: r.nickname, avatar: r.avatar }));
}

// The one thing the profile card needs to decide which button to show:
// 'self' | 'friends' | 'outgoing' (I asked them) | 'incoming' (they asked
// me) | 'none'.
async function getFriendRequestStatus(accountId, otherId) {
  if (accountId === otherId) return 'self';
  if (await areFriends(accountId, otherId)) return 'friends';
  const { rows } = await pool.query(
    `SELECT from_id FROM friend_requests WHERE (from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1)`,
    [accountId, otherId]
  );
  if (!rows.length) return 'none';
  return rows[0].from_id === accountId ? 'outgoing' : 'incoming';
}

// ── Stats ──────────────────────────────────────────────────────
// Each of these is a single atomic upsert (INSERT ... ON CONFLICT), so
// concurrent games finishing at the same moment for the same account
// can never race each other or lose an update. GREATEST/LEAST ignore
// NULLs in Postgres, so a brand-new row (no trick/game recorded yet)
// is handled correctly the first time either lands, regardless of order.

async function recordGameStarted(accountId) {
  await pool.query(
    `INSERT INTO stats (account_id, games_played) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET games_played = stats.games_played + 1, updated_at = now()`,
    [accountId]
  );
}

async function recordTrick(accountId, trickScore) {
  await pool.query(
    `INSERT INTO stats (account_id, best_trick, worst_trick) VALUES ($1, $2, $2)
     ON CONFLICT (account_id) DO UPDATE SET
       best_trick = GREATEST(stats.best_trick, $2),
       worst_trick = LEAST(stats.worst_trick, $2),
       updated_at = now()`,
    [accountId, trickScore]
  );
}

async function recordRound(accountId, roundDelta) {
  await pool.query(
    `INSERT INTO stats (account_id, best_round, worst_round) VALUES ($1, $2, $2)
     ON CONFLICT (account_id) DO UPDATE SET
       best_round = GREATEST(stats.best_round, $2),
       worst_round = LEAST(stats.worst_round, $2),
       updated_at = now()`,
    [accountId, roundDelta]
  );
}

async function recordQueenTaken(accountId) {
  await pool.query(
    `INSERT INTO stats (account_id, queen_spades_taken) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET
       queen_spades_taken = stats.queen_spades_taken + 1,
       updated_at = now()`,
    [accountId]
  );
}

async function recordGameFinished(accountId, finalScore, moonsThisGame) {
  const endedPositive = finalScore > 0 ? 1 : 0;
  const endedNegative = finalScore < 0 ? 1 : 0;
  await pool.query(
    `INSERT INTO stats (
       account_id, games_finished, best_game, worst_game, moons_total, moons_best_game,
       points_total, ended_positive, ended_negative, win_streak_current, win_streak_best
     )
     VALUES ($1, 1, $2, $2, $3, $3, $2, $4, $5, $4, $4)
     ON CONFLICT (account_id) DO UPDATE SET
       games_finished = stats.games_finished + 1,
       best_game = GREATEST(stats.best_game, $2),
       worst_game = LEAST(stats.worst_game, $2),
       moons_total = stats.moons_total + $3,
       moons_best_game = GREATEST(stats.moons_best_game, $3),
       points_total = stats.points_total + $2,
       ended_positive = stats.ended_positive + $4,
       ended_negative = stats.ended_negative + $5,
       win_streak_current = CASE WHEN $4 = 1 THEN stats.win_streak_current + 1 ELSE 0 END,
       win_streak_best = GREATEST(stats.win_streak_best,
         CASE WHEN $4 = 1 THEN stats.win_streak_current + 1 ELSE 0 END),
       updated_at = now()`,
    [accountId, finalScore, moonsThisGame, endedPositive, endedNegative]
  );
}

// ── Blitz (short casual games) ─────────────────────────────────
// Same atomic-upsert shape as the casual writes above, just landing in
// the blitz_* columns so a 4-round score can't distort a 16-round average.

async function recordBlitzGameStarted(accountId) {
  await pool.query(
    `INSERT INTO stats (account_id, blitz_games_played) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET
       blitz_games_played = stats.blitz_games_played + 1, updated_at = now()`,
    [accountId]
  );
}

async function recordBlitzGameFinished(accountId, finalScore, moonsThisGame) {
  await pool.query(
    `INSERT INTO stats (
       account_id, blitz_games_finished, blitz_best_game, blitz_worst_game,
       blitz_points_total, blitz_moons_total
     )
     VALUES ($1, 1, $2, $2, $2, $3)
     ON CONFLICT (account_id) DO UPDATE SET
       blitz_games_finished = stats.blitz_games_finished + 1,
       blitz_best_game = GREATEST(stats.blitz_best_game, $2),
       blitz_worst_game = LEAST(stats.blitz_worst_game, $2),
       blitz_points_total = stats.blitz_points_total + $2,
       blitz_moons_total = stats.blitz_moons_total + $3,
       updated_at = now()`,
    [accountId, finalScore, moonsThisGame]
  );
}

// ── Casual games finished, by match length (4/8/12/16 rounds) ──
// Covers BOTH Blitz lengths (4/8/12) and the plain 16-round game — the
// split casual/Blitz write sites above still own the aggregate figures
// (best/worst/average), this is purely the per-length finished count, and
// natural-only (see its one call site in recordGameFinishedForAll).
const CASUAL_LENGTH_COLUMNS = {
  4: 'games_finished_4', 8: 'games_finished_8',
  12: 'games_finished_12', 16: 'games_finished_16',
};
async function recordCasualLengthFinished(accountId, roundsTotal) {
  const col = CASUAL_LENGTH_COLUMNS[roundsTotal];
  if (!col) return; // defensive: only the four offered lengths are ever valid
  await pool.query(
    `INSERT INTO stats (account_id, ${col}) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET ${col} = stats.${col} + 1, updated_at = now()`,
    [accountId]
  );
}

// ── Daily Challenge ────────────────────────────────────────────

// ON CONFLICT DO NOTHING, not DO UPDATE: a second submission for the same
// day must never overwrite the first one's score.
async function recordDailyScore(accountId, date, score, tricksWon, shotMoon) {
  await pool.query(
    `INSERT INTO daily_challenge_scores (account_id, challenge_date, score, tricks_won, shot_moon)
     VALUES ($1, $2::date, $3, $4, $5)
     ON CONFLICT (account_id, challenge_date) DO NOTHING`,
    [accountId, date, score, tricksWon, !!shotMoon]
  );
}

async function getDailyScore(accountId, date) {
  const { rows } = await pool.query(
    `SELECT score, tricks_won, shot_moon FROM daily_challenge_scores
     WHERE account_id = $1 AND challenge_date = $2::date`,
    [accountId, date]
  );
  const r = rows[0];
  return r ? { score: r.score, tricksWon: r.tricks_won, shotMoon: r.shot_moon } : null;
}

// Extends the streak when yesterday was played, restarts it at 1 after a
// gap, and is a no-op if today is already banked — all decided inside the
// one statement so two writes landing at once can't double-count.
async function bumpDailyStreak(accountId, date) {
  const { rows } = await pool.query(
    `INSERT INTO daily_stats (account_id, streak, best_streak, days_played, last_played)
     VALUES ($1, 1, 1, 1, $2::date)
     ON CONFLICT (account_id) DO UPDATE SET
       streak = CASE
         WHEN daily_stats.last_played = $2::date     THEN daily_stats.streak
         WHEN daily_stats.last_played = $2::date - 1 THEN daily_stats.streak + 1
         ELSE 1 END,
       best_streak = GREATEST(daily_stats.best_streak, CASE
         WHEN daily_stats.last_played = $2::date     THEN daily_stats.streak
         WHEN daily_stats.last_played = $2::date - 1 THEN daily_stats.streak + 1
         ELSE 1 END),
       days_played = daily_stats.days_played
         + CASE WHEN daily_stats.last_played = $2::date THEN 0 ELSE 1 END,
       last_played = $2::date,
       updated_at = now()
     RETURNING streak, best_streak, days_played`,
    [accountId, date]
  );
  const r = rows[0];
  return { streak: r.streak, bestStreak: r.best_streak, daysPlayed: r.days_played };
}

// The stored `streak` is only still live if the last play was today or
// yesterday — otherwise it has already lapsed and should read 0, even
// though the row still holds its old value until the next play rewrites it.
async function getDailyStreak(accountId, today) {
  const { rows } = await pool.query(
    `SELECT streak, best_streak, days_played,
            (last_played = $2::date)     AS played_today,
            (last_played = $2::date - 1) AS played_yesterday
     FROM daily_stats WHERE account_id = $1`,
    [accountId, today]
  );
  const r = rows[0];
  if (!r) return { streak: 0, bestStreak: 0, daysPlayed: 0 };
  const live = r.played_today || r.played_yesterday;
  return { streak: live ? r.streak : 0, bestStreak: r.best_streak, daysPlayed: r.days_played };
}

async function getDailyLeaderboard(date, limit = 25) {
  const { rows } = await pool.query(
    `SELECT d.account_id, a.nickname, a.avatar, d.score, d.tricks_won, d.shot_moon
     FROM daily_challenge_scores d JOIN accounts a ON a.id = d.account_id
     WHERE d.challenge_date = $1::date
     ORDER BY d.score DESC, d.created_at ASC
     LIMIT $2`,
    [date, limit]
  );
  return rows.map(r => ({
    accountId: r.account_id, nickname: r.nickname, avatar: r.avatar,
    score: r.score, tricksWon: r.tricks_won, shotMoon: r.shot_moon,
  }));
}

// Where one player placed on a given day, plus how many played at all —
// used to pin a "you" row when they're outside the top slice.
async function getDailyStanding(accountId, date) {
  const { rows } = await pool.query(
    `SELECT rnk, score, total FROM (
       SELECT account_id, score,
              RANK() OVER (ORDER BY score DESC) AS rnk,
              COUNT(*) OVER () AS total
       FROM daily_challenge_scores WHERE challenge_date = $1::date
     ) t WHERE account_id = $2`,
    [date, accountId]
  );
  const r = rows[0];
  if (!r) return null;
  return { position: Number(r.rnk), score: r.score, entries: Number(r.total) };
}

async function getStats(accountId) {
  const { rows } = await pool.query(`SELECT * FROM stats WHERE account_id = $1`, [accountId]);
  const s = rows[0];
  return {
    gamesPlayed: s ? s.games_played : 0,
    gamesFinished: s ? s.games_finished : 0,
    bestTrick: s ? s.best_trick : null,
    worstTrick: s ? s.worst_trick : null,
    bestRound: s ? s.best_round : null,
    worstRound: s ? s.worst_round : null,
    bestGame: s ? s.best_game : null,
    worstGame: s ? s.worst_game : null,
    moonsTotal: s ? s.moons_total : 0,
    moonsBestGame: s ? s.moons_best_game : 0,
    queenSpadesTaken: s ? s.queen_spades_taken : 0,
    avgPoints: s && s.games_finished > 0 ? Math.round((s.points_total / s.games_finished) * 10) / 10 : null,
    endedPositive: s ? s.ended_positive : 0,
    endedNegative: s ? s.ended_negative : 0,
    winStreakBest: s ? s.win_streak_best : 0,
    blitzGamesPlayed: s ? s.blitz_games_played : 0,
    blitzGamesFinished: s ? s.blitz_games_finished : 0,
    blitzBestGame: s ? s.blitz_best_game : null,
    blitzWorstGame: s ? s.blitz_worst_game : null,
    blitzMoonsTotal: s ? s.blitz_moons_total : 0,
    blitzAvgPoints: s && s.blitz_games_finished > 0
      ? Math.round((s.blitz_points_total / s.blitz_games_finished) * 10) / 10
      : null,
    // Every casual variant's running +/- combined into one lifetime figure
    // — points_total is standard casual only (recordGameFinished) and
    // blitz_points_total is Blitz only (recordBlitzGameFinished), two
    // mutually-exclusive write sites (see isBlitz(G) in server.js), so
    // summing them can't double-count a single game either way.
    totalPointsCasual: s ? (s.points_total + s.blitz_points_total) : 0,
    // Natural-finish-only, by match length — see recordCasualLengthFinished.
    gamesFinished4: s ? s.games_finished_4 : 0,
    gamesFinished8: s ? s.games_finished_8 : 0,
    gamesFinished12: s ? s.games_finished_12 : 0,
    gamesFinished16: s ? s.games_finished_16 : 0,
  };
}

// ── Ranked ─────────────────────────────────────────────────────
// Ranked gets its own table, entirely separate from casual `stats` — same
// atomic-upsert, order-independent pattern, but nothing here ever touches
// or is touched by a casual game, and vice versa.

async function getOrCreateRankedProfile(accountId) {
  const { rows } = await pool.query(
    `SELECT mmr, placement_games_played FROM ranked_stats WHERE account_id = $1`,
    [accountId]
  );
  const s = rows[0];
  return {
    mmr: s ? s.mmr : RANKED_STARTING_MMR,
    placementGamesPlayed: s ? s.placement_games_played : 0,
  };
}

// Placement games (the first 5) apply DOUBLE the MMR delta, so a new
// player's first handful of results move them roughly to where they
// belong instead of the normal per-game rate crawling them there over
// dozens of games. Whether THIS game is still a placement game is read
// from placement_games_played as it stood BEFORE this game — `FOR UPDATE`
// locks that row for the duration of the transaction, so two ranked
// results finishing for the same account at once can't both read the
// pre-increment count and both apply double.
async function applyRankedMmr(accountId, mmrDelta) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: existing } = await client.query(
      `SELECT mmr, placement_games_played FROM ranked_stats WHERE account_id = $1 FOR UPDATE`,
      [accountId]
    );
    // No row yet means this is this account's very first ranked result,
    // which is definitionally a placement game.
    const wasPlacement = existing.length ? existing[0].placement_games_played < 5 : true;
    // Where this game started, for the result card's before -> after animation.
    // Read here, not rebuilt as mmr - delta: the 0 floor makes that wrong.
    const mmrBefore = existing.length ? existing[0].mmr : RANKED_STARTING_MMR;
    const appliedDelta = mmrDelta * (wasPlacement ? 2 : 1);
    // The ::int casts are NOT decoration. `$3 + $2` adds two untyped parameters
    // and Postgres refuses it ("operator is not unique: unknown + unknown"), so
    // from 2026-08-18 (the commit that replaced the literal `1000 + $2` with the
    // starting-MMR parameter) until this fix EVERY ranked result failed, was
    // retried, and was dropped: placement stayed 0/5 and MMR never moved.
    // Verified against a real Postgres engine (PGlite): the uncast SQL fails,
    // this version inserts and updates correctly. Keep every use of $2/$3 cast.
    const { rows } = await client.query(
      `INSERT INTO ranked_stats (account_id, mmr, placement_games_played, mmr_highest, mmr_lowest)
       VALUES ($1, GREATEST(0, $3::int + $2::int), 1, GREATEST(0, $3::int + $2::int), GREATEST(0, $3::int + $2::int))
       ON CONFLICT (account_id) DO UPDATE SET
         mmr = GREATEST(0, ranked_stats.mmr + $2::int),
         placement_games_played = LEAST(5, ranked_stats.placement_games_played + 1),
         mmr_highest = GREATEST(ranked_stats.mmr_highest, GREATEST(0, ranked_stats.mmr + $2::int)),
         mmr_lowest = LEAST(ranked_stats.mmr_lowest, GREATEST(0, ranked_stats.mmr + $2::int)),
         updated_at = now()
       RETURNING mmr, placement_games_played`,
      [accountId, appliedDelta, RANKED_STARTING_MMR]
    );
    await client.query('COMMIT');
    // appliedDelta/wasPlacement are additive: callers that only read
    // {mmr, placementGamesPlayed} are unaffected. The counter above is
    // CAPPED at 5, so it cannot tell the 5th placement game from the 50th —
    // wasPlacement is what lets the caller know whether a rank change is a
    // real promotion or just the first reveal.
    return { mmr: rows[0].mmr, placementGamesPlayed: rows[0].placement_games_played,
             appliedDelta, wasPlacement, mmrBefore };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

async function getLeaderboard(limit = 50) {
  const { rows } = await pool.query(
    `SELECT s.account_id, a.nickname, a.avatar, s.mmr, s.placement_games_played
     FROM ranked_stats s JOIN accounts a ON a.id = s.account_id
     ORDER BY s.mmr DESC LIMIT $1`,
    [limit]
  );
  return rows.map(r => ({
    accountId: r.account_id, nickname: r.nickname, avatar: r.avatar, mmr: r.mmr,
    placementGamesPlayed: r.placement_games_played,
  }));
}

// A player's overall position on the full ladder, even when they're well
// outside the top-N slice `getLeaderboard` returns — used to pin a "you"
// row at the bottom when someone isn't visible in the top list.
async function getRankForAccount(accountId) {
  const { rows } = await pool.query(
    `SELECT rnk, mmr, placement_games_played FROM (
       SELECT account_id, mmr, placement_games_played,
              RANK() OVER (ORDER BY mmr DESC) AS rnk
       FROM ranked_stats
     ) t WHERE account_id = $1`,
    [accountId]
  );
  const s = rows[0];
  if (!s) return null;
  return { position: s.rnk, mmr: s.mmr, placementGamesPlayed: s.placement_games_played };
}

async function recordRankedGameStarted(accountId) {
  await pool.query(
    `INSERT INTO ranked_stats (account_id, games_played) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET games_played = ranked_stats.games_played + 1, updated_at = now()`,
    [accountId]
  );
}

async function recordRankedTrick(accountId, trickScore) {
  await pool.query(
    `INSERT INTO ranked_stats (account_id, worst_trick) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET
       worst_trick = LEAST(ranked_stats.worst_trick, $2),
       updated_at = now()`,
    [accountId, trickScore]
  );
}

async function recordRankedRound(accountId, roundDelta) {
  await pool.query(
    `INSERT INTO ranked_stats (account_id, best_round, worst_round) VALUES ($1, $2, $2)
     ON CONFLICT (account_id) DO UPDATE SET
       best_round = GREATEST(ranked_stats.best_round, $2),
       worst_round = LEAST(ranked_stats.worst_round, $2),
       updated_at = now()`,
    [accountId, roundDelta]
  );
}

async function recordRankedQueenTaken(accountId) {
  await pool.query(
    `INSERT INTO ranked_stats (account_id, queen_spades_taken) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET
       queen_spades_taken = ranked_stats.queen_spades_taken + 1,
       updated_at = now()`,
    [accountId]
  );
}

async function recordRankedGameFinished(accountId, finalScore, moonsThisGame) {
  const endedPositive = finalScore > 0 ? 1 : 0;
  const endedNegative = finalScore < 0 ? 1 : 0;
  await pool.query(
    `INSERT INTO ranked_stats (
       account_id, games_finished, best_game, worst_game, moons_total, moons_best_game,
       points_total, ended_positive, ended_negative
     )
     VALUES ($1, 1, $2, $2, $3, $3, $2, $4, $5)
     ON CONFLICT (account_id) DO UPDATE SET
       games_finished = ranked_stats.games_finished + 1,
       best_game = GREATEST(ranked_stats.best_game, $2),
       worst_game = LEAST(ranked_stats.worst_game, $2),
       moons_total = ranked_stats.moons_total + $3,
       moons_best_game = GREATEST(ranked_stats.moons_best_game, $3),
       points_total = ranked_stats.points_total + $2,
       ended_positive = ranked_stats.ended_positive + $4,
       ended_negative = ranked_stats.ended_negative + $5,
       updated_at = now()`,
    [accountId, finalScore, moonsThisGame, endedPositive, endedNegative]
  );
}

async function getRankedStats(accountId) {
  const { rows } = await pool.query(`SELECT * FROM ranked_stats WHERE account_id = $1`, [accountId]);
  const s = rows[0];
  return {
    gamesPlayed: s ? s.games_played : 0,
    gamesFinished: s ? s.games_finished : 0,
    worstTrick: s ? s.worst_trick : null,
    bestRound: s ? s.best_round : null,
    worstRound: s ? s.worst_round : null,
    bestGame: s ? s.best_game : null,
    worstGame: s ? s.worst_game : null,
    moonsTotal: s ? s.moons_total : 0,
    moonsBestGame: s ? s.moons_best_game : 0,
    queenSpadesTaken: s ? s.queen_spades_taken : 0,
    avgPoints: s && s.games_finished > 0 ? Math.round((s.points_total / s.games_finished) * 10) / 10 : null,
    endedPositive: s ? s.ended_positive : 0,
    endedNegative: s ? s.ended_negative : 0,
    mmrHighest: s ? s.mmr_highest : null,
    mmrLowest: s ? s.mmr_lowest : null,
    // The ranked counterpart to getStats()' totalPointsCasual — ranked's
    // own points_total, already accumulated for avgPoints above, just not
    // previously surfaced on its own.
    totalPointsRanked: s ? s.points_total : 0,
  };
}

// ── Achievements ───────────────────────────────────────────────
// Same atomic-upsert discipline as every other write in this file, so two
// games finishing at the same instant for the same account can't lose an
// increment. Every one of these is called through server.js's trackStat(),
// which retries — that's why they must stay purely additive and
// order-independent.

// One call per finished game, taking every per-game flag at once rather
// than one query per counter — a game end already fans out to the casual
// or ranked writer, and this adds exactly one more round-trip instead of
// six.
async function recordAchievementGame(accountId, {
  completed = 0, completedFull = 0, won = 0, wonPositive = 0,
  rankedWon = 0, moons = 0, fourSuit = 0,
  queens = 0, dealerRounds = 0, slams = 0, cleanRounds = 0, queenless = 0,
  bestRound = 0, worstRound = 0, bestGame = 0, worstGame = 0,
} = {}) {
  // ONE call carrying every per-game figure rather than a round trip each.
  // The counters add; the best/worst columns take GREATEST/LEAST so they
  // are records rather than running totals, and so a retry (trackStat
  // retries three times) is idempotent for them — re-applying the same
  // record can never move it.
  await pool.query(
    `INSERT INTO achievement_stats (
       account_id, games_completed, games_completed_full, games_won,
       games_won_positive, ranked_games_won, moons_total, four_suit_games,
       queens_taken, dealer_rounds, slams, clean_rounds, queenless_games,
       best_round, worst_round, best_game, worst_game
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT (account_id) DO UPDATE SET
       games_completed = achievement_stats.games_completed + $2,
       games_completed_full = achievement_stats.games_completed_full + $3,
       games_won = achievement_stats.games_won + $4,
       games_won_positive = achievement_stats.games_won_positive + $5,
       ranked_games_won = achievement_stats.ranked_games_won + $6,
       moons_total = achievement_stats.moons_total + $7,
       four_suit_games = achievement_stats.four_suit_games + $8,
       queens_taken = achievement_stats.queens_taken + $9,
       dealer_rounds = achievement_stats.dealer_rounds + $10,
       slams = achievement_stats.slams + $11,
       clean_rounds = achievement_stats.clean_rounds + $12,
       queenless_games = achievement_stats.queenless_games + $13,
       best_round = GREATEST(achievement_stats.best_round, $14),
       worst_round = LEAST(achievement_stats.worst_round, $15),
       best_game = GREATEST(achievement_stats.best_game, $16),
       worst_game = LEAST(achievement_stats.worst_game, $17),
       updated_at = now()`,
    [accountId, completed, completedFull, won, wonPositive, rankedWon, moons,
     fourSuit, queens, dealerRounds, slams, cleanRounds, queenless,
     bestRound, worstRound, bestGame, worstGame]
  );
}

// Counted across every mode, unlike stats.queen_spades_taken /
// ranked_stats.queen_spades_taken which are deliberately mode-split.
async function recordAchievementQueen(accountId) {
  await pool.query(
    `INSERT INTO achievement_stats (account_id, queens_taken) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET
       queens_taken = achievement_stats.queens_taken + 1, updated_at = now()`,
    [accountId]
  );
}

async function recordDealerRound(accountId) {
  await pool.query(
    `INSERT INTO achievement_stats (account_id, dealer_rounds) VALUES ($1, 1)
     ON CONFLICT (account_id) DO UPDATE SET
       dealer_rounds = achievement_stats.dealer_rounds + 1, updated_at = now()`,
    [accountId]
  );
}

// Steady Hand (ach_steady_hand) — flips ONE of the four length flags to
// TRUE, idempotent (re-earning an already-earned length is a harmless
// no-op, not a double-count). See the achievement_stats table comment in
// ensureSchema for why this is 4 booleans rather than a counter.
const CLEAN_LENGTH_COLUMNS = {
  4: 'clean_length_4', 8: 'clean_length_8',
  12: 'clean_length_12', 16: 'clean_length_16',
};
async function recordCleanLengthGame(accountId, roundsTotal) {
  const col = CLEAN_LENGTH_COLUMNS[roundsTotal];
  if (!col) return; // defensive: only the four offered lengths are ever valid
  await pool.query(
    `INSERT INTO achievement_stats (account_id, ${col}) VALUES ($1, TRUE)
     ON CONFLICT (account_id) DO UPDATE SET ${col} = TRUE, updated_at = now()`,
    [accountId]
  );
}

// mmrPeak comes straight off ranked_stats rather than being mirrored into
// achievement_stats — see the table comment in ensureSchema.
async function getAchievementStats(accountId) {
  const { rows } = await pool.query(
    `SELECT a.*, r.mmr_highest,
            -- Houses finished = house-final boss tables cleared. The campaign's
            -- internal level ids are 1-100 Spades, 101-200 Hearts, 201-300
            -- Clubs, 301-400 Diamonds, so the finals are 100/200/300/400.
            (SELECT COUNT(*) FROM campaign_level_results c
              WHERE c.account_id = k.account_id AND c.cleared
                AND c.level_id IN (100, 200, 300, 400)) AS houses_completed,
            -- Perfectionist: campaign tables cleared at GOLD (one row per level,
            -- so this is a count of distinct levels, never of attempts).
            (SELECT COUNT(*) FROM campaign_level_results c2
              WHERE c2.account_id = k.account_id AND c2.gold
                AND c2.level_id <= 400) AS gold_levels   -- the Hundred Tables only: 400 stays "every table" (World Tour is 401+)
     FROM (SELECT $1::int AS account_id) k
     LEFT JOIN achievement_stats a ON a.account_id = k.account_id
     LEFT JOIN ranked_stats r ON r.account_id = k.account_id`,
    [accountId]
  );
  const s = rows[0] || {};
  return {
    gamesCompleted: s.games_completed || 0,
    gamesCompletedFull: s.games_completed_full || 0,
    gamesWon: s.games_won || 0,
    gamesWonPositive: s.games_won_positive || 0,
    rankedGamesWon: s.ranked_games_won || 0,
    queensTaken: s.queens_taken || 0,
    moonsTotal: s.moons_total || 0,
    fourSuitGames: s.four_suit_games || 0,
    dealerRounds: s.dealer_rounds || 0,
    slams: s.slams || 0,
    cleanRounds: s.clean_rounds || 0,
    queenlessGames: s.queenless_games || 0,
    bestRound: s.best_round || 0,
    worstRound: s.worst_round || 0,
    bestGame: s.best_game || 0,
    worstGame: s.worst_game || 0,
    mmrPeak: s.mmr_highest || 0,
    housesCompleted: Number(s.houses_completed) || 0,
    goldLevels: Number(s.gold_levels) || 0,
    // Steady Hand — how many of the 4 match lengths have ever been
    // finished naturally with no round going negative. Summed here
    // rather than stored as its own counter so the 4 flags stay the
    // single source of truth (see recordCleanLengthGame).
    cleanLengthCount: (s.clean_length_4 ? 1 : 0) + (s.clean_length_8 ? 1 : 0)
      + (s.clean_length_12 ? 1 : 0) + (s.clean_length_16 ? 1 : 0),
  };
}

// ── Equipped cosmetics ─────────────────────────────────────────
// seen_achievements is a comma-joined ID list, not a jsonb array or its
// own table: it's a write-once-per-unlock marker whose only job is to
// stop the unlock celebration firing twice, so it never needs to be
// queried by element.
async function getCosmetics(accountId) {
  const { rows } = await pool.query(
    `SELECT scene, card_front, crest, crest2, title, rank_set, table_theme, music, seen_achievements
     FROM player_cosmetics WHERE account_id = $1`,
    [accountId]
  );
  const c = rows[0];
  return {
    scene: (c && c.scene) || null,
    cardFront: (c && c.card_front) || null,
    crest: (c && c.crest) || null,
    // Second, independent crest slot — same "" unequip / NULL storage
    // convention as every other column here.
    crest2: (c && c.crest2) || null,
    title: (c && c.title) || null,
    rankSet: (c && c.rank_set) || null,
    tableTheme: (c && c.table_theme) || null,
    music: (c && c.music) || null,
    seen: c && c.seen_achievements ? c.seen_achievements.split(',').filter(Boolean) : [],
  };
}

// COALESCE against the incoming value being NULL would make "unequip"
// impossible, so an explicit empty string is the unequip signal and is
// stored as NULL. The caller (server.js) has already validated every ID
// against what the account has actually unlocked.
async function saveCosmetics(accountId, { scene, cardFront, crest, crest2, title, rankSet, tableTheme, music }) {
  const norm = v => (v === undefined ? undefined : (v || null));
  const s = norm(scene), cf = norm(cardFront), cr = norm(crest), cr2 = norm(crest2), t = norm(title), rs = norm(rankSet), tt = norm(tableTheme), mu = norm(music);
  await pool.query(
    `INSERT INTO player_cosmetics (account_id, scene, card_front, crest, crest2, title, rank_set, table_theme, music)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $16)
     ON CONFLICT (account_id) DO UPDATE SET
       scene = CASE WHEN $9 THEN $2 ELSE player_cosmetics.scene END,
       card_front = CASE WHEN $10 THEN $3 ELSE player_cosmetics.card_front END,
       crest = CASE WHEN $11 THEN $4 ELSE player_cosmetics.crest END,
       crest2 = CASE WHEN $12 THEN $5 ELSE player_cosmetics.crest2 END,
       title = CASE WHEN $13 THEN $6 ELSE player_cosmetics.title END,
       rank_set = CASE WHEN $14 THEN $7 ELSE player_cosmetics.rank_set END,
       table_theme = CASE WHEN $15 THEN $8 ELSE player_cosmetics.table_theme END,
       music = CASE WHEN $17 THEN $16 ELSE player_cosmetics.music END,
       updated_at = now()`,
    [accountId, s ?? null, cf ?? null, cr ?? null, cr2 ?? null, t ?? null, rs ?? null, tt ?? null,
     s !== undefined, cf !== undefined, cr !== undefined, cr2 !== undefined, t !== undefined, rs !== undefined, tt !== undefined,
     mu ?? null, mu !== undefined]
  );
  return getCosmetics(accountId);
}

// Adds IDs to the "already celebrated" set. Union rather than replace, so
// two tabs open at once can't clobber each other's markers.
async function markAchievementsSeen(accountId, ids) {
  if (!ids || !ids.length) return;
  const joined = ids.join(',');
  await pool.query(
    `INSERT INTO player_cosmetics (account_id, seen_achievements) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET
       seen_achievements = (
         SELECT string_agg(DISTINCT x, ',')
         FROM unnest(string_to_array(
           COALESCE(NULLIF(player_cosmetics.seen_achievements, ''), $2) || ',' || $2, ','
         )) AS x
         WHERE x <> ''
       ),
       updated_at = now()`,
    [accountId, joined]
  );
}

// ── Credits ──────────────────────────────────────────────────────
// Every grant goes through here. Returns the new balance, or null when
// the grant was a duplicate (the ledger's UNIQUE constraint caught a
// retry) so the caller can tell "paid" from "already paid".
// referenceId must be stable for a given payable event — a game's
// code+startedAt, a daily's date — which is exactly what makes the
// retry safe.
async function grantCredits(accountId, amount, type, referenceId) {
  if (!accountId || !amount) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO credit_transactions (account_id, amount, type, reference_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
      [accountId, amount, type, String(referenceId)]
    );
    if (!ins.rows.length) { await client.query('ROLLBACK'); return null; }
    const { rows } = await client.query(
      `UPDATE accounts SET credit_balance = credit_balance + $2,
              lifetime_credits_earned = lifetime_credits_earned + GREATEST($2,0)
       WHERE id = $1 RETURNING credit_balance, lifetime_credits_earned`,
      [accountId, amount]
    );
    await client.query('COMMIT');
    return { balance: rows[0].credit_balance, lifetime: rows[0].lifetime_credits_earned };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

async function getCredits(accountId) {
  const { rows } = await pool.query(
    `SELECT credit_balance, lifetime_credits_earned FROM accounts WHERE id = $1`, [accountId]);
  if (!rows.length) return { balance: 0, lifetime: 0 };
  return { balance: rows[0].credit_balance, lifetime: rows[0].lifetime_credits_earned };
}

// Claims TODAY's single casual credit slot for one specific game.
// The conditional WHERE makes it atomic, so two casual games finishing at
// the same instant can't both be paid; matching on the stored reference
// makes it idempotent, so trackStat retrying the SAME game still gets its
// payout. Returns true if this game holds today's slot.
async function claimCasualCreditDay(accountId, date, referenceId) {
  const { rowCount } = await pool.query(
    `UPDATE accounts SET last_casual_credit_date = $2::date, last_casual_credit_ref = $3
     WHERE id = $1 AND (last_casual_credit_date IS NULL
                     OR last_casual_credit_date <> $2::date
                     OR last_casual_credit_ref = $3)`,
    [accountId, date, String(referenceId)]
  );
  return rowCount > 0;
}

// Buys an item. Balance can never go negative: the guard is in the WHERE,
// so an over-spend updates no row instead of writing a negative balance.
// Returns {ok, balance} or {ok:false, reason}.
async function purchaseItem(accountId, itemId, price) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const owned = await client.query(
      `INSERT INTO player_purchases (account_id, item_id, price_paid)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING item_id`,
      [accountId, itemId, price]
    );
    if (!owned.rows.length) { await client.query('ROLLBACK'); return { ok: false, reason: 'owned' }; }
    const paid = await client.query(
      `UPDATE accounts SET credit_balance = credit_balance - $2
       WHERE id = $1 AND credit_balance >= $2 RETURNING credit_balance`,
      [accountId, price]
    );
    if (!paid.rows.length) { await client.query('ROLLBACK'); return { ok: false, reason: 'funds' }; }
    await client.query(
      `INSERT INTO credit_transactions (account_id, amount, type, reference_id)
       VALUES ($1,$2,'spend',$3) ON CONFLICT DO NOTHING`,
      [accountId, -price, itemId]
    );
    await client.query('COMMIT');
    return { ok: true, balance: paid.rows[0].credit_balance };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

// The one piece of cosmetic availability that is STORED rather than
// re-derived. Everything else (achievement crests, titles, rank sets) is
// still computed fresh from achievement_stats every time, so retuning a
// threshold still takes effect immediately for everyone — a bought item
// simply ORs into that result and can never be revoked by a retune.
async function getPurchases(accountId) {
  const { rows } = await pool.query(
    `SELECT item_id FROM player_purchases WHERE account_id = $1`, [accountId]);
  return rows.map(r => r.item_id);
}

// Table ids the player has cleared — what unlocks the campaign rewards
// (chapter backgrounds, boss avatars) in the Shop.
async function getClearedLevelIds(accountId) {
  const { rows } = await pool.query(
    `SELECT level_id FROM campaign_level_results WHERE account_id = $1 AND cleared`, [accountId]);
  return rows.map(r => r.level_id);
}

// ── Campaign Mode ────────────────────────────────────────────────
async function ensureCampaignProgressRow(accountId) {
  await pool.query(
    `INSERT INTO campaign_progress (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING`,
    [accountId]
  );
}

// How many attempts an account holds right now. Below the cap the clock
// refills one per interval (never past the cap). AT OR ABOVE the cap
// nothing refills and nothing is clipped: Shop purchases are allowed to
// carry the pool past the cap (e.g. 24/15), and that surplus has to survive
// every read. Returns the whole intervals that elapsed too, since the
// callers advance the stored refill timestamp by exactly that many.
function attemptsNow(current, lastRefillMs, nowMs, maxAttempts, refillMs) {
  if (current >= maxAttempts) return { available: current, elapsed: 0 };
  const elapsed = Math.max(0, Math.floor((nowMs - lastRefillMs) / refillMs));
  return { available: Math.min(maxAttempts, current + elapsed), elapsed };
}

// Assembles everything the map screen needs in one round trip, same
// composition style as getAchievementStats: one row per table, defaulted
// in JS rather than requiring a prior row to exist (ensureCampaignProgressRow
// guarantees campaign_progress has one; campaign_level_results legitimately
// has zero rows for a fresh account, which is fine — an empty list).
// Attempts are computed here at READ time from attempts_last_refill_at,
// the same leaky-bucket liveness pattern getDailyStreak uses for streaks —
// no background refill job, the getter just computes what should have
// accrued since the stored timestamp.
async function getCampaignState(accountId, maxAttempts, refillMs) {
  await ensureCampaignProgressRow(accountId);
  const { rows: prows } = await pool.query(
    `SELECT highest_unlocked_level, attempts_current, attempts_last_refill_at, story_cues_seen
     FROM campaign_progress WHERE account_id = $1`,
    [accountId]
  );
  const p = prows[0];
  const { rows: results } = await pool.query(
    `SELECT level_id, best_score, best_metric, cleared, gold, times_played
     FROM campaign_level_results WHERE account_id = $1`,
    [accountId]
  );
  // The table after a cleared one must be open. Saving a result and opening the next table are separate writes, so a restart or a
  // database hiccup between them left the next table locked for good. Tables 1-500 are one line, so repair it from the results.
  // (Past 500 the World Tour continents can be played in any order and are gated by the results themselves: campaignLevelOpen.)
  const owed = Math.max(0, ...results.filter(r => r.cleared && r.level_id <= 500).map(r => r.level_id + 1));
  if (owed > p.highest_unlocked_level) {
    await pool.query(
      `UPDATE campaign_progress SET highest_unlocked_level = $2::int, updated_at = now()
       WHERE account_id = $1 AND highest_unlocked_level < $2::int`, [accountId, owed]);
    p.highest_unlocked_level = owed;
  }
  const now = Date.now();
  const lastRefill = new Date(p.attempts_last_refill_at).getTime();
  const { available, elapsed: elapsedRefills } = attemptsNow(p.attempts_current, lastRefill, now, maxAttempts, refillMs);
  return {
    highestUnlockedLevel: p.highest_unlocked_level,
    attempts: {
      available, max: maxAttempts,
      nextRefillAt: available >= maxAttempts ? null : lastRefill + refillMs * (elapsedRefills + 1),
    },
    storyCuesSeen: p.story_cues_seen ? p.story_cues_seen.split(',').filter(Boolean) : [],
    results: results.map(r => ({
      levelId: r.level_id, bestScore: r.best_score, bestMetric: r.best_metric, cleared: r.cleared, gold: r.gold, timesPlayed: r.times_played,
    })),
  };
}

// Row-locked read-modify-write so two rapid level-starts from the same
// account can't both spend the same last attempt. elapsedRefills only
// advances attempts_last_refill_at by whole intervals, so partial progress
// toward the next refill is never lost on consumption — same reasoning
// bumpDailyStreak's single-statement CASE uses to stay race-safe.
async function consumeCampaignAttempt(accountId, maxAttempts, refillMs) {
  await ensureCampaignProgressRow(accountId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT attempts_current, attempts_last_refill_at FROM campaign_progress WHERE account_id = $1 FOR UPDATE`,
      [accountId]
    );
    const row = rows[0];
    const now = Date.now();
    const lastRefill = new Date(row.attempts_last_refill_at).getTime();
    const { available, elapsed: elapsedRefills } = attemptsNow(row.attempts_current, lastRefill, now, maxAttempts, refillMs);
    if (available < 1) { await client.query('ROLLBACK'); return { ok: false, available: 0 }; }
    const newAttempts = available - 1;
    // Dropping down from the cap (or from above it) starts the refill clock
    // NOW — the stored timestamp is stale from however long the pool sat
    // full, and keeping it would hand back a free attempt almost at once.
    const newRefillAt = row.attempts_current >= maxAttempts
      ? new Date(now)
      : elapsedRefills > 0 ? new Date(lastRefill + elapsedRefills * refillMs) : row.attempts_last_refill_at;
    await client.query(
      `UPDATE campaign_progress SET attempts_current = $2, attempts_last_refill_at = $3, updated_at = now() WHERE account_id = $1`,
      [accountId, newAttempts, newRefillAt]
    );
    await client.query('COMMIT');
    return { ok: true, available: newAttempts };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

// Buys a pack of campaign attempts, straight into the same pool the free
// refill uses — it may end up past the cap (14/15 + 10 = 24/15). The one
// rule is that you can only buy while BELOW the cap, so a full pool can't
// be topped up and stockpiled; a purchase at 14/15 is the way to end up
// over it, and nothing more can be bought until play drops you back under.
// Payment and delivery are one transaction, and the row lock makes the
// below-the-cap check and the add atomic (two rapid taps can't both pass
// it). The balance guard lives in the WHERE, as in purchaseItem. This is
// REPEATABLE, so the ledger reference is unique per purchase rather than
// the item id.
async function purchaseAttempts(accountId, packId, amount, price, maxAttempts, refillMs) {
  await ensureCampaignProgressRow(accountId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT attempts_current, attempts_last_refill_at FROM campaign_progress WHERE account_id = $1 FOR UPDATE`,
      [accountId]
    );
    const row = rows[0];
    const now = Date.now();
    const lastRefill = new Date(row.attempts_last_refill_at).getTime();
    const { available, elapsed } = attemptsNow(row.attempts_current, lastRefill, now, maxAttempts, refillMs);
    if (available >= maxAttempts) { await client.query('ROLLBACK'); return { ok: false, reason: 'full' }; }
    const paid = await client.query(
      `UPDATE accounts SET credit_balance = credit_balance - $2
       WHERE id = $1 AND credit_balance >= $2 RETURNING credit_balance`,
      [accountId, price]
    );
    if (!paid.rows.length) { await client.query('ROLLBACK'); return { ok: false, reason: 'funds' }; }
    const newRefillAt = elapsed > 0 ? new Date(lastRefill + elapsed * refillMs) : row.attempts_last_refill_at;
    await client.query(
      `UPDATE campaign_progress SET attempts_current = $2, attempts_last_refill_at = $3, updated_at = now() WHERE account_id = $1`,
      [accountId, available + amount, newRefillAt]
    );
    await client.query(
      `INSERT INTO credit_transactions (account_id, amount, type, reference_id)
       VALUES ($1,$2,'spend_attempts',$3)`,
      [accountId, -price, packId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)]
    );
    await client.query('COMMIT');
    return { ok: true, balance: paid.rows[0].credit_balance, available: available + amount };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

// ── Daily Challenge podium payouts ──────────────────────────────
async function isDailySettled(date) {
  const { rows } = await pool.query(
    `SELECT 1 FROM daily_rewards_settled WHERE challenge_date = $1::date`, [date]);
  return rows.length > 0;
}

// Pays the top three of a FINISHED day. `payouts` maps placement -> credits
// ({1:100, 2:50, 3:25}); placement is standard competition ranking, so a tie
// shares it (same generosity rule the rest of the game uses). Rows at or
// below `floorScore` are the forfeit punishment, not a real result, and
// never place. Safe to re-run: every grant is idempotent on
// (account, 'daily_podium', date), the daily_rewards row is ON CONFLICT DO
// NOTHING, and the day is only marked settled after everything succeeded —
// a crash midway just retries the rest next time.
async function settleDailyRewards(date, payouts, floorScore) {
  const { rows } = await pool.query(
    `SELECT account_id, score, rnk FROM (
       SELECT account_id, score, RANK() OVER (ORDER BY score DESC) AS rnk
       FROM daily_challenge_scores
       WHERE challenge_date = $1::date AND score > $2
     ) t WHERE rnk <= 3`,
    [date, floorScore]
  );
  const paid = [];
  for (const r of rows) {
    const place = Number(r.rnk);
    const credits = payouts[place];
    if (!credits) continue;
    await grantCredits(r.account_id, credits, 'daily_podium', date);
    await pool.query(
      `INSERT INTO daily_rewards (account_id, challenge_date, place, credits)
       VALUES ($1, $2::date, $3, $4) ON CONFLICT (account_id, challenge_date) DO NOTHING`,
      [r.account_id, date, place, credits]
    );
    paid.push({ accountId: r.account_id, place, credits });
  }
  await pool.query(
    `INSERT INTO daily_rewards_settled (challenge_date) VALUES ($1::date) ON CONFLICT DO NOTHING`, [date]);
  return paid;
}

// How many FINISHED days this account won, and how many it placed top-3 on.
// Computed from the scores themselves rather than from daily_rewards, so it
// covers history from before podium payouts existed. Same rules as the
// payout: ties share a placement, a forfeit (score <= floorScore) never
// places, and today is excluded because it isn't over yet. The filter on
// account_id sits OUTSIDE the subquery on purpose — the ranks must be worked
// out against everybody who played that day.
async function getDailyPodiumCounts(accountId, today, floorScore) {
  const { rows } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE rnk = 1) AS wins,
            COUNT(*) FILTER (WHERE rnk <= 3) AS top3
     FROM (
       SELECT account_id,
              RANK() OVER (PARTITION BY challenge_date ORDER BY score DESC) AS rnk
       FROM daily_challenge_scores
       WHERE challenge_date < $2::date AND score > $3
     ) t
     WHERE account_id = $1`,
    [accountId, today, floorScore]
  );
  return { wins: Number(rows[0].wins) || 0, top3: Number(rows[0].top3) || 0 };
}

// Podium results the player hasn't been shown yet, oldest first.
async function getPendingDailyRewards(accountId) {
  const { rows } = await pool.query(
    `SELECT to_char(challenge_date, 'YYYY-MM-DD') AS date, place, credits
     FROM daily_rewards WHERE account_id = $1 AND NOT notified
     ORDER BY challenge_date ASC`,
    [accountId]
  );
  return rows.map(r => ({ date: r.date, place: r.place, credits: r.credits }));
}

async function ackDailyRewards(accountId, dates) {
  if (!Array.isArray(dates) || !dates.length) return;
  await pool.query(
    `UPDATE daily_rewards SET notified = TRUE
     WHERE account_id = $1 AND challenge_date = ANY($2::date[])`,
    [accountId, dates]
  );
}

// best_score/cleared/gold are records (GREATEST / OR), safe to re-apply.
// times_played is a plain +1 — safe under trackStat's retries only because
// the CALLER guards with an in-memory one-shot flag before ever invoking
// this (see submitCampaignLevelResult in server.js), same as every other
// trackStat-wrapped write in this codebase.
// `metric` is the level's own mission figure (margin / tricks won) or null; GREATEST ignores a NULL on either side.
async function upsertCampaignLevelResult(accountId, levelId, score, cleared, gold, metric) {
  const { rows } = await pool.query(
    `INSERT INTO campaign_level_results (account_id, level_id, best_score, cleared, gold, times_played, best_metric)
     VALUES ($1, $2, $3, $4, $5, 1, $6::int)
     ON CONFLICT (account_id, level_id) DO UPDATE SET
       best_score = GREATEST(campaign_level_results.best_score, $3),
       best_metric = GREATEST(campaign_level_results.best_metric, $6::int),
       cleared = campaign_level_results.cleared OR $4,
       gold = campaign_level_results.gold OR $5,
       times_played = campaign_level_results.times_played + 1,
       updated_at = now()
     RETURNING cleared, gold, times_played`,
    [accountId, levelId, score, !!cleared, !!gold, metric == null ? null : Math.round(metric)]
  );
  return rows[0];
}

// Account-wide campaign totals — moons/queens are plain +N counters (safe
// under retry for the same one-shot-guarded-caller reason as times_played
// above), best_hand/worst_hand are GREATEST/LEAST records (Postgres's
// GREATEST/LEAST ignore NULL arguments, so these work correctly against a
// brand-new account's still-NULL columns with no COALESCE needed). Called
// once per level, alongside upsertCampaignLevelResult, from
// submitCampaignLevelResult — bestHand/worstHand are that level's own
// best/worst individual HAND (not the level's total, which can span up to
// 4 hands on a boss table), so a boss level contributes up to 4 candidate
// hands in one call via moons/queens already being level-wide sums.
async function recordCampaignHandStats(accountId, { moons, queens, bestHand, worstHand }) {
  await ensureCampaignProgressRow(accountId);
  await pool.query(
    `UPDATE campaign_progress SET
       moons_total = moons_total + $2,
       queen_spades_taken = queen_spades_taken + $3,
       best_hand = GREATEST(best_hand, $4),
       worst_hand = LEAST(worst_hand, $5),
       updated_at = now()
     WHERE account_id = $1`,
    [accountId, moons, queens, bestHand, worstHand]
  );
}

// Same composition style as getAchievementStats/buildCampaignMapPayload —
// one row per table, defaulted in JS. attempts/levelsWon/goldLevels/
// totalScore are derived straight from campaign_level_results (no need to
// track them separately in campaign_progress); moons/queens/best/worst
// hand live in campaign_progress since they're not level-scoped.
async function getCampaignStats(accountId) {
  const { rows: prog } = await pool.query(
    `SELECT moons_total, queen_spades_taken, best_hand, worst_hand
     FROM campaign_progress WHERE account_id = $1`,
    [accountId]
  );
  const { rows: agg } = await pool.query(
    `SELECT COALESCE(SUM(times_played), 0) AS attempts,
            COUNT(*) FILTER (WHERE cleared) AS levels_won,
            COUNT(*) FILTER (WHERE gold) AS gold_levels,
            COALESCE(SUM(best_score), 0) AS total_score
     FROM campaign_level_results WHERE account_id = $1`,
    [accountId]
  );
  const p = prog[0];
  const a = agg[0];
  return {
    attemptsUsed: Number(a.attempts),
    levelsWon: Number(a.levels_won),
    goldLevels: Number(a.gold_levels),
    totalScore: Number(a.total_score),
    bestHand: p ? p.best_hand : null,
    worstHand: p ? p.worst_hand : null,
    moonsTotal: p ? p.moons_total : 0,
    queenSpadesTaken: p ? p.queen_spades_taken : 0,
  };
}

// Never moves the frontier backward — a replay of an already-cleared
// earlier level can't un-unlock anything past it. Reports whether this
// call actually moved the frontier (not just GREATEST's post-update
// value, which would say "yes" even when replaying a level whose next
// level was already unlocked) so the client only fires the "new level
// unlocked" fanfare on a genuine first clear of the current frontier.
async function advanceCampaignUnlock(accountId, levelId) {
  await ensureCampaignProgressRow(accountId);
  const { rows: before } = await pool.query(
    `SELECT highest_unlocked_level FROM campaign_progress WHERE account_id = $1`, [accountId]);
  const prev = before[0].highest_unlocked_level;
  const target = levelId + 1;
  if (target <= prev) return { highestUnlockedLevel: prev, advanced: false };
  const { rows } = await pool.query(
    `UPDATE campaign_progress SET highest_unlocked_level = $2, updated_at = now()
     WHERE account_id = $1 RETURNING highest_unlocked_level`,
    [accountId, target]
  );
  return { highestUnlockedLevel: rows[0].highest_unlocked_level, advanced: true };
}

// Same union-on-write approach as markAchievementsSeen, so two tabs open
// on the same account can't clobber each other's seen-cue markers.
// Forget the World Tour story scenes (ids starting with wt_) for ONE account, so they play again. Same filter as the one-time migration
// reset_wt_story_v1 (LIKE with ESCAPE '!' so the underscore is literal: wt_... but not wtx_... / wtc_...). Returns 1 if anything was removed.
async function resetWtStory(accountId) {
  const { rows } = await pool.query(
    `UPDATE campaign_progress
        SET story_cues_seen = NULLIF((
              SELECT string_agg(x, ',')
              FROM unnest(string_to_array(story_cues_seen, ',')) AS x
              WHERE x <> '' AND x NOT LIKE 'wt!_%' ESCAPE '!'), ''),
            updated_at = now()
      WHERE account_id = $1 AND story_cues_seen LIKE '%wt!_%' ESCAPE '!'
      RETURNING account_id`,
    [accountId]
  );
  return rows.length;
}

async function markCampaignCuesSeen(accountId, ids) {
  if (!ids || !ids.length) return;
  await ensureCampaignProgressRow(accountId);
  const joined = ids.join(',');
  await pool.query(
    `UPDATE campaign_progress SET
       story_cues_seen = (
         SELECT string_agg(DISTINCT x, ',')
         FROM unnest(string_to_array(
           COALESCE(NULLIF(story_cues_seen, ''), $2) || ',' || $2, ','
         )) AS x
         WHERE x <> ''
       ),
       updated_at = now()
     WHERE account_id = $1`,
    [accountId, joined]
  );
}

// For the level-detail popup's "Friends" section. Every friend is
// listed (LEFT JOIN), even one who's never played this level — the
// client renders those as "not played" rather than omitting them,
// same "show the gap, don't hide it" reasoning as an empty leaderboard.
// Gated on the REQUESTER having cleared this level themselves first —
// otherwise a friend's score/gold is "extra information" about a level
// the player hasn't beaten yet (how hard it really is, whether Gold is
// realistic). Checked server-side, not just hidden in the UI, same
// "don't trust the client to hide it" reasoning evaluateAchievements
// already uses for secret achievements — a crafted client asking this
// socket event directly must get nothing back either. The PK lookup is
// effectively free (account_id, level_id) is campaign_level_results'
// primary key.
async function getCampaignFriendsResults(accountId, levelId) {
  const { rows: mine } = await pool.query(
    `SELECT cleared FROM campaign_level_results WHERE account_id = $1 AND level_id = $2`,
    [accountId, levelId]
  );
  if (!mine[0] || !mine[0].cleared) return { locked: true, rows: [] };
  const { rows } = await pool.query(
    `SELECT a.id, a.nickname, a.avatar, r.best_score, r.best_metric, r.cleared, r.gold
     FROM friendships f
     JOIN accounts a ON a.id = f.friend_id
     LEFT JOIN campaign_level_results r ON r.account_id = a.id AND r.level_id = $2
     WHERE f.account_id = $1
     ORDER BY r.cleared DESC NULLS LAST, r.gold DESC NULLS LAST,
              r.best_metric DESC NULLS LAST, r.best_score DESC NULLS LAST, a.nickname ASC`,
    [accountId, levelId]
  );
  return {
    locked: false,
    rows: rows.map(r => ({
      id: r.id, nickname: r.nickname, avatar: r.avatar,
      played: r.best_score !== null, bestScore: r.best_score, bestMetric: r.best_metric,
      cleared: !!r.cleared, gold: !!r.gold,
    })),
  };
}

// ── Campaign hand snapshots (survive a redeploy) ─────────────────
// Returns true when the row was written, false when a newer instance already owns it (epoch fence).
async function saveCampaignSnapshot(token, code, accountId, epoch, state) {
  // RETURNING (not rowCount) so "was it written" reads the same on every driver; an upsert refused by the
  // WHERE returns no row.
  const { rows } = await pool.query(
    `INSERT INTO campaign_room_snapshots (token, code, account_id, epoch, state, updated_at)
     VALUES ($1::text, $2::text, $3::int, $4::int, $5::text, now())
     ON CONFLICT (token) DO UPDATE
       SET code = EXCLUDED.code, epoch = EXCLUDED.epoch, state = EXCLUDED.state, updated_at = now()
       WHERE campaign_room_snapshots.epoch <= EXCLUDED.epoch
     RETURNING epoch`,
    [token, code, accountId, epoch, state]
  );
  return rows.length > 0;
}
async function loadCampaignSnapshot(code, token) {
  const { rows } = await pool.query(
    `SELECT state, epoch FROM campaign_room_snapshots WHERE token = $1::text AND code = $2::text`, [token, code]);
  return rows[0] || null;
}
async function deleteCampaignSnapshot(token) {
  await pool.query(`DELETE FROM campaign_room_snapshots WHERE token = $1::text`, [token]);
}
// Every saved hand of one account: a new table replaces them all.
async function deleteCampaignSnapshotsForAccount(accountId) {
  await pool.query(`DELETE FROM campaign_room_snapshots WHERE account_id = $1::int`, [accountId]);
}
// Snapshots nobody came back for (a hand abandoned for weeks). Run once at boot.
async function purgeCampaignSnapshots(days) {
  const { rows } = await pool.query(
    `DELETE FROM campaign_room_snapshots WHERE updated_at < now() - ($1::int * interval '1 day') RETURNING token`, [days]);
  return rows.length;
}

module.exports = {
  pool, ensureSchema, toPublic,
  saveCampaignSnapshot, loadCampaignSnapshot, deleteCampaignSnapshot, deleteCampaignSnapshotsForAccount, purgeCampaignSnapshots,
  createAccount, findAccountByUsername, findAccountById,
  createSession, findAccountByToken, deleteSession, updateProfile,
  setAccountEmail, findAccountByEmail, createPasswordReset, findValidPasswordReset,
  usePasswordResets, updatePassword, deleteSessionsForAccount, deleteAccount,
  getOrCreateFriendCode, findAccountByFriendCode, addFriend, removeFriend, areFriends, getFriends,
  sendFriendRequest, acceptFriendRequest, declineFriendRequest, cancelFriendRequest,
  getIncomingFriendRequests, getFriendRequestStatus,
  recordGameStarted, recordTrick, recordRound, recordGameFinished, recordQueenTaken, getStats,
  recordBlitzGameStarted, recordBlitzGameFinished, recordCasualLengthFinished,
  recordDailyScore, getDailyScore, bumpDailyStreak, getDailyStreak,
  getDailyLeaderboard, getDailyStanding,
  getOrCreateRankedProfile, applyRankedMmr, getLeaderboard, getRankForAccount,
  recordRankedGameStarted, recordRankedTrick, recordRankedRound,
  recordRankedQueenTaken, recordRankedGameFinished, getRankedStats,
  recordAchievementGame, recordAchievementQueen, recordDealerRound, getAchievementStats,
  recordCleanLengthGame,
  getCosmetics, saveCosmetics, markAchievementsSeen,
  grantCredits, getCredits, claimCasualCreditDay, purchaseItem, getPurchases,
  getCampaignState, consumeCampaignAttempt, upsertCampaignLevelResult,
  advanceCampaignUnlock, markCampaignCuesSeen, resetWtStory, getCampaignFriendsResults,
  recordCampaignHandStats, getCampaignStats,
  getDailyPodiumCounts, getClearedLevelIds, purchaseAttempts, isDailySettled, settleDailyRewards, getPendingDailyRewards, ackDailyRewards,
};
