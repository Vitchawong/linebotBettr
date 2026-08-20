const { Pool } = require('pg');

// Works with Render Postgres, Neon, Supabase, etc. — anything that gives you
// a DATABASE_URL. Local Postgres (no SSL) still works because we skip SSL
// when the URL points at localhost.
const isLocal = (process.env.DATABASE_URL || '').includes('localhost');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

pool.on('error', (err) => {
  // Fires for idle-client errors (e.g. the DB restarting). Don't crash the
  // whole process over it — just log it.
  console.error('Unexpected Postgres pool error:', err);
});

// How many raw messages to keep per user. Per the PRD (2.2), the DB should
// hold summary-based memory, not the full raw log — this bounds the raw
// `messages` table to a rolling window instead of unbounded storage,
// which also reduces PDPA deletion/encryption exposure. Trimmed rows are
// gone for good; whatever they contained should already be folded into
// `users.memory` by the time trimHistory() runs (see its call site in
// index.js's summarizeMemory()).
const MESSAGE_RETENTION_LIMIT = 15;

// How many free messages a user gets before the bot should start nudging
// them toward the 30-Day Bettr Reset. Kept here so it's next to the schema
// that tracks it.
const FREE_MESSAGE_LIMIT = 30;

// Separate, tighter cap specifically for images on free tier — images
// already force escalation to the large model (see needsLargeModel in
// index.js), making them the most expensive thing a free user can send.
// Shares the same rolling reset period as FREE_MESSAGE_LIMIT.
const IMAGE_LIMIT = 3;

// Placeholder conversion rate for the manual "เติม X บาท" chat command —
// there's no real PromptPay pricing table yet, so this is just 1:1 baht-
// to-credit for testing. Replace once real per-tier fixed pricing exists
// (per the PRD: "PromptPay QR ราคาตายตัวตาม tier").
const CREDIT_PER_BAHT = 1;

// ---- Schema ----
// content is stored as JSONB because it can be a plain string (text
// message) or an array of Anthropic content blocks (e.g. an image block).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  user_id                 TEXT PRIMARY KEY,
  persona                 TEXT NOT NULL DEFAULT 'ben',
  tier                    TEXT NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'paid')),
  program_state           TEXT NOT NULL DEFAULT 'none',
  message_count           INTEGER NOT NULL DEFAULT 0,
  image_count             INTEGER NOT NULL DEFAULT 0,
  message_count_reset_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  credit_balance          INTEGER NOT NULL DEFAULT 0,
  memory                  TEXT NOT NULL DEFAULT '',
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id          BIGSERIAL PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content     JSONB NOT NULL,
  persona     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_messages_user_created
  ON messages (user_id, created_at);
`;

async function initSchema() {
  await pool.query(SCHEMA);
  // Migrations for columns added after the table already existed in some
  // deployments. No-ops if already present.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS memory TEXT NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS message_count_reset_at TIMESTAMPTZ NOT NULL DEFAULT now()`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS image_count INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS credit_balance INTEGER NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS persona TEXT`);
  console.log('DB schema ready.');
}

// ---- Users ----

// Creates the user row on first contact if it doesn't exist yet, and always
// returns the current row. Cheap upsert-then-select pattern.
async function ensureUser(userId) {
  const { rows } = await pool.query(
    `INSERT INTO users (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING *`,
    [userId]
  );
  return rows[0];
}

async function getPersona(userId) {
  const user = await ensureUser(userId);
  return user.persona;
}

async function setPersona(userId, persona) {
  await ensureUser(userId);
  await pool.query('UPDATE users SET persona = $2 WHERE user_id = $1', [userId, persona]);
}

async function getTier(userId) {
  const user = await ensureUser(userId);
  return user.tier;
}

// tier: 'free' | 'paid'. In production, call this from your payment
// webhook handler once billing is wired up; for now it's also reachable
// via the "tier: paid" / "tier: free" chat command for manual testing.
async function setTier(userId, tier) {
  await ensureUser(userId);
  await pool.query('UPDATE users SET tier = $2 WHERE user_id = $1', [userId, tier]);
}

async function getProgramState(userId) {
  const user = await ensureUser(userId);
  return user.program_state;
}

async function setProgramState(userId, programState) {
  await ensureUser(userId);
  await pool.query('UPDATE users SET program_state = $2 WHERE user_id = $1', [userId, programState]);
}

// The running memory summary produced by SUMMARIZATION_PROMPT (see
// prompts.js) — a compact "what we know about this user" string, not raw
// history. Empty string for a brand-new user.
async function getMemory(userId) {
  const user = await ensureUser(userId);
  return user.memory;
}

async function setMemory(userId, memory) {
  await ensureUser(userId);
  await pool.query('UPDATE users SET memory = $2 WHERE user_id = $1', [userId, memory]);
}

// Increments message_count (always) and image_count (only if isImage is
// true) for the CURRENT rolling 30-day period, resetting BOTH together if
// the period has expired since message_count_reset_at. One atomic UPDATE
// so concurrent messages from the same user can't race and double-reset,
// and so the two counters can never drift onto different periods.
async function incrementCounters(userId, isImage) {
  await ensureUser(userId);
  const { rows } = await pool.query(
    `UPDATE users
     SET
       message_count = CASE
         WHEN now() - message_count_reset_at >= interval '30 days' THEN 1
         ELSE message_count + 1
       END,
       image_count = CASE
         WHEN now() - message_count_reset_at >= interval '30 days' THEN $2::int
         ELSE image_count + $2::int
       END,
       message_count_reset_at = CASE
         WHEN now() - message_count_reset_at >= interval '30 days' THEN now()
         ELSE message_count_reset_at
       END
     WHERE user_id = $1
     RETURNING message_count, image_count`,
    [userId, isImage ? 1 : 0]
  );
  return { messageCount: rows[0].message_count, imageCount: rows[0].image_count };
}

async function getImageCount(userId) {
  const user = await ensureUser(userId);
  return user.image_count;
}

async function getMessageCount(userId) {
  const user = await ensureUser(userId);
  return user.message_count;
}

// ---- Credits ----
// Purchased usage quota, separate from tier and never expiring (per PRD
// 2.5). Meant to be spent when a free-tier user would otherwise hit the
// hard message/image cap — see the call sites in index.js.

async function getCredits(userId) {
  const user = await ensureUser(userId);
  return user.credit_balance;
}

// Adds `amount` credits and returns the new balance. Called from the
// manual "เติม X บาท" chat command for now (see index.js); swap the
// call site for a real payment webhook handler once one exists.
async function addCredits(userId, amount) {
  await ensureUser(userId);
  const { rows } = await pool.query(
    `UPDATE users SET credit_balance = credit_balance + $2
     WHERE user_id = $1
     RETURNING credit_balance`,
    [userId, amount]
  );
  return rows[0].credit_balance;
}

// Atomically spends `cost` credits if (and only if) the balance covers
// it. Returns the new balance on success, or null if there weren't
// enough credits (balance is left untouched in that case — the WHERE
// clause makes this safe against a negative balance even under
// concurrent calls).
async function spendCredit(userId, cost = 1) {
  await ensureUser(userId);
  const { rows } = await pool.query(
    `UPDATE users SET credit_balance = credit_balance - $2
     WHERE user_id = $1 AND credit_balance >= $2
     RETURNING credit_balance`,
    [userId, cost]
  );
  return rows.length > 0 ? rows[0].credit_balance : null;
}

// ---- Chat history ----

// Appends one message (role + content) to a user's history. `persona` is
// the persona active at the time — recorded for assistant turns so a
// later persona switch can tell "old voice" turns apart from the current
// one (see getHistory's `currentPersona` param below). Pass null/omit for
// contexts where it doesn't matter (e.g. user turns).
async function pushMessage(userId, role, content, persona = null) {
  await ensureUser(userId);
  await pool.query(
    'INSERT INTO messages (user_id, role, content, persona) VALUES ($1, $2, $3, $4)',
    [userId, role, JSON.stringify(content), persona]
  );
}

// Returns messages for a user, oldest first, formatted as the Anthropic
// `messages` array expects: [{ role, content }].
//
// `limit`: cap on how many recent messages come back, or null/0 for the
// user's entire (post-trim) history.
//
// `persona`: if provided, ONLY messages tagged with that persona are
// returned — Ben's conversation and Belle's conversation are fully
// isolated from each other. A user turn sent while talking to Ben is
// tagged 'ben' and is invisible when the user is talking to Belle, and
// vice versa. Pass null/omit to get everything regardless of persona
// (used by memory summarization, which wants the full picture across
// both personas rather than a persona-scoped conversation).
async function getHistory(userId, limit = null, persona = null) {
  const conditions = ['user_id = $1'];
  const params = [userId];

  if (persona) {
    params.push(persona);
    conditions.push(`persona = $${params.length}`);
  }

  let query = `SELECT role, content FROM messages WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC`;

  if (limit) {
    params.push(limit);
    query += ` LIMIT $${params.length}`;
  }

  const { rows } = await pool.query(query, params);
  return rows.reverse().map((row) => ({ role: row.role, content: row.content }));
}

// Deletes all but the most recent `keep` messages for a user. Intended to
// run right after a successful summarizeMemory() cycle (see index.js) —
// at that point the trimmed rows' content is already folded into
// users.memory, so nothing is lost, just the raw duplicate copy.
async function trimHistory(userId, keep = MESSAGE_RETENTION_LIMIT) {
  await pool.query(
    `DELETE FROM messages
     WHERE user_id = $1
       AND id NOT IN (
         SELECT id FROM messages
         WHERE user_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2
       )`,
    [userId, keep]
  );
}

module.exports = {
  pool,
  initSchema,
  ensureUser,
  getPersona,
  setPersona,
  getTier,
  setTier,
  getProgramState,
  setProgramState,
  getMemory,
  setMemory,
  incrementCounters,
  getMessageCount,
  getImageCount,
  getCredits,
  addCredits,
  spendCredit,
  pushMessage,
  getHistory,
  trimHistory,
  FREE_MESSAGE_LIMIT,
  IMAGE_LIMIT,
  CREDIT_PER_BAHT,
  MESSAGE_RETENTION_LIMIT,
};