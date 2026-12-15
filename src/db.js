import { randomBytes } from 'node:crypto';

let activeDatabase = null;
export const db = new Proxy({}, {
  get(_target, property) {
    if (!activeDatabase) throw new Error('Database adapter has not been initialized.');
    const value = activeDatabase[property];
    return typeof value === 'function' ? value.bind(activeDatabase) : value;
  },
});

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS users (
    id                    TEXT PRIMARY KEY,
    email                 TEXT NOT NULL UNIQUE,
    password_hash         TEXT NOT NULL,
    name                  TEXT NOT NULL,
    phone                 TEXT,
    role                  TEXT NOT NULL DEFAULT 'user',
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    ob_done               INTEGER NOT NULL DEFAULT 0,
    password_set          INTEGER NOT NULL DEFAULT 1,
    day                   INTEGER NOT NULL DEFAULT 1,
    day_done              TEXT NOT NULL DEFAULT '[]',
    last_365_date         TEXT,
    mode365               TEXT NOT NULL DEFAULT 'fragmente',
    series365             INTEGER NOT NULL DEFAULT 3,
    beginner_type         TEXT NOT NULL DEFAULT 'diamant',
    filter                TEXT NOT NULL DEFAULT 'all',
    tip_index             INTEGER NOT NULL DEFAULT 0,
    consent               TEXT,
    ref_code              TEXT NOT NULL UNIQUE,
    sponsor_id            TEXT REFERENCES users(id) ON DELETE SET NULL,
    ref_used              INTEGER NOT NULL DEFAULT 0,
    ref_rewarded_at       TEXT,
    plan                  TEXT NOT NULL DEFAULT 'base',
    plan_status           TEXT NOT NULL DEFAULT 'none',
    billing_provider      TEXT,
    stripe_customer_id    TEXT,
    stripe_subscription_id TEXT,
    current_period_end    TEXT,
    cancel_at_period_end  INTEGER NOT NULL DEFAULT 0,
    subscribed_at         TEXT,
    refund_requested_at   TEXT,
    refunded_at           TEXT,
    last_invoice_id       TEXT,
    paypal_subscription_id TEXT,
    paypal_last_sale_id   TEXT,
    adult_confirmed_at    TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
  CREATE INDEX IF NOT EXISTS idx_users_stripe_customer ON users(stripe_customer_id);
  CREATE INDEX IF NOT EXISTS idx_users_stripe_sub ON users(stripe_subscription_id);

  CREATE TABLE IF NOT EXISTS paypal_plans (
    plan        TEXT PRIMARY KEY,
    plan_id     TEXT NOT NULL,
    product_id  TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS login_sessions (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    last_seen   TEXT NOT NULL,
    ip          TEXT,
    user_agent  TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON login_sessions(user_id);

  CREATE TABLE IF NOT EXISTS oauth_accounts (
    provider    TEXT NOT NULL,
    subject     TEXT NOT NULL,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email       TEXT,
    created_at  TEXT NOT NULL,
    PRIMARY KEY (provider, subject)
  );

  CREATE INDEX IF NOT EXISTS idx_oauth_user ON oauth_accounts(user_id);

  CREATE TABLE IF NOT EXISTS challenge_progress (
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    challenge_id TEXT NOT NULL,
    sets         INTEGER NOT NULL DEFAULT 0,
    done         INTEGER NOT NULL DEFAULT 0,
    updated_at   TEXT NOT NULL,
    PRIMARY KEY (user_id, challenge_id)
  );

  CREATE TABLE IF NOT EXISTS workouts (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    challenge_id TEXT NOT NULL,
    reps         INTEGER NOT NULL,
    detail       TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_workouts_user_date ON workouts(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS referrals (
    id              TEXT PRIMARY KEY,
    sponsor_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filleul_id      TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    code            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    created_at      TEXT NOT NULL,
    converted_at    TEXT,
    rewarded_at     TEXT,
    revoked_at      TEXT,
    stripe_invoice_id TEXT,
    reward_note     TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_referrals_sponsor ON referrals(sponsor_id);

  CREATE TABLE IF NOT EXISTS billing_events (
    id          TEXT PRIMARY KEY,
    type        TEXT NOT NULL,
    user_id     TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sandbox_checkouts (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan        TEXT NOT NULL,
    token_hash  TEXT NOT NULL UNIQUE,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    consumed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id         TEXT PRIMARY KEY,
    user_id    TEXT,
    action     TEXT NOT NULL,
    meta       TEXT,
    ip         TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, created_at DESC);
`;

export function initializeDatabase(database, { migrate = true } = {}) {
  activeDatabase = database;
  activeDatabase.exec(schema);

  if (!migrate) return;

  /* Migration douce pour les bases deja creees avant l'ajout des comptes OAuth,
     de PayPal et de la confirmation de majorite. */
  const columns = activeDatabase.prepare('PRAGMA table_info(users)').all();
  const has = (name) => columns.some((column) => column.name === name);
  const additions = [
    ['password_set', 'ALTER TABLE users ADD COLUMN password_set INTEGER NOT NULL DEFAULT 1'],
    ['paypal_subscription_id', 'ALTER TABLE users ADD COLUMN paypal_subscription_id TEXT'],
    ['paypal_last_sale_id', 'ALTER TABLE users ADD COLUMN paypal_last_sale_id TEXT'],
    ['adult_confirmed_at', 'ALTER TABLE users ADD COLUMN adult_confirmed_at TEXT'],
  ];
  for (const [name, sql] of additions) {
    if (!has(name)) activeDatabase.exec(sql);
  }
  activeDatabase.exec('CREATE INDEX IF NOT EXISTS idx_users_paypal_sub ON users(paypal_subscription_id)');
}

export const now = () => new Date().toISOString();

export function newId(prefix = 'usr') {
  return `${prefix}_${randomBytes(12).toString('hex')}`;
}

export function refCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return `MAX-${out}`;
}

export function audit(userId, action, meta, ip) {
  try {
    db.prepare(
      `INSERT INTO audit_log (id, user_id, action, meta, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(newId('aud'), userId ?? null, action, meta ? JSON.stringify(meta) : null, ip ?? null, now());
  } catch (err) {
    console.error('[audit]', err.message);
  }
}

/* Verrou d'ecriture simple autour des transitions de facturation/parrainage. */
export function transaction(fn) {
  if (typeof db.transactionSync === 'function') return db.transactionSync(fn);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}
