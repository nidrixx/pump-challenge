import { db, now, newId, refCode, audit } from './db.js';
import { config } from './config.js';
import {
  hashPassword,
  verifyPassword,
  sha256,
  randomToken,
  parseCookies,
  cleanText,
  normalizeEmail,
} from './security.js';

export const SESSION_COOKIE = 'pe_session';

export function effectivePlan(user) {
  if (!user) return 'base';
  if (user.role === 'admin' || user.role === 'founder') return 'max';
  if (!user.plan || user.plan === 'base') return 'base';
  if (user.refunded_at) return 'base';
  const end = user.current_period_end ? Date.parse(user.current_period_end) : 0;
  if (Number.isFinite(end) && end > Date.now()) return user.plan;
  return 'base';
}

export function planRank(plan) {
  return plan === 'max' ? 2 : plan === 'avance' ? 1 : 0;
}

export function subscriptionView(user) {
  if (!user) return null;
  if (user.role === 'founder') {
    return {
      plan: 'max',
      status: 'founder',
      startedAt: user.created_at,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      provider: 'founder',
      sandbox: false,
      refundRequestedAt: null,
      refundedAt: null,
      lifetime: true,
    };
  }
  if (!user.plan || user.plan === 'base' || !user.subscribed_at) return null;
  const refunded = Boolean(user.refunded_at);
  const status = refunded
    ? 'refunded'
    : user.cancel_at_period_end
      ? 'cancelled'
      : user.plan_status || 'active';
  return {
    plan: user.plan,
    status,
    startedAt: user.subscribed_at,
    currentPeriodEnd: user.current_period_end,
    cancelAtPeriodEnd: Boolean(user.cancel_at_period_end),
    provider: user.billing_provider || null,
    sandbox: user.billing_provider === 'sandbox',
    refundRequestedAt: user.refund_requested_at || null,
    refundedAt: user.refunded_at || null,
    lifetime: false,
  };
}

export function publicUser(user) {
  if (!user) return null;
  const oauthProviders = db
    .prepare('SELECT provider FROM oauth_accounts WHERE user_id = ? ORDER BY provider')
    .all(user.id)
    .map((row) => row.provider);
  return {
    id: user.id,
    name: user.name,
    mail: user.email,
    phone: user.phone || null,
    method: user.billing_provider ? 'Email' : 'Email',
    role: user.role,
    createdAt: user.created_at,
    plan: effectivePlan(user),
    storedPlan: user.plan,
    subscription: subscriptionView(user),
    founder: user.role === 'founder',
    hasPassword: Boolean(user.password_set),
    oauthProviders,
    obDone: Boolean(user.ob_done),
    refCode: user.ref_code,
    referral: {
      sponsorId: user.sponsor_id || null,
      used: Boolean(user.ref_used),
      rewardedAt: user.ref_rewarded_at || null,
    },
  };
}

export async function createUser({ email, password, name, phone, ip }) {
  const id = newId('usr');
  const ts = now();
  let code = refCode();
  for (let i = 0; i < 5; i += 1) {
    const exists = db.prepare('SELECT 1 FROM users WHERE ref_code = ?').get(code);
    if (!exists) break;
    code = refCode();
  }
  const hash = await hashPassword(password);
  db.prepare(
    `INSERT INTO users (id, email, password_hash, name, phone, created_at, updated_at, ref_code)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, email, hash, name, phone || null, ts, ts, code);
  audit(id, 'account_created', { email }, ip);
  return getUserById(id);
}

export function getUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
}

/* ------------------------------------------------------------------ */
/*  Connexion Google / Apple (OAuth 2.0 + OpenID Connect)             */
/* ------------------------------------------------------------------ */

export function getUserByOAuth(provider, subject) {
  return (
    db
      .prepare(
        `SELECT u.* FROM oauth_accounts o JOIN users u ON u.id = o.user_id
         WHERE o.provider = ? AND o.subject = ?`
      )
      .get(provider, subject) || null
  );
}

function linkOAuthAccount(provider, subject, userId, email) {
  db.prepare(
    `INSERT OR IGNORE INTO oauth_accounts (provider, subject, user_id, email, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(provider, subject, userId, email || null, now());
}

/**
 * Retrouve ou cree le compte lie a une identite Google/Apple verifiee.
 * - un compte OAuth deja lie est reconnecte ;
 * - sinon, si l'email est verifie par le fournisseur, on rattache le compte
 *   existant (pas de doublon) ;
 * - sinon, on cree un compte sans mot de passe utilisable.
 */
export async function loginWithOAuth({ provider, subject, email, name, emailVerified, ip }) {
  if (provider !== 'google' && provider !== 'apple') {
    throw Object.assign(new Error('Fournisseur de connexion inconnu.'), {
      status: 400,
      code: 'unknown_provider',
    });
  }
  if (!subject || String(subject).length > 255) {
    throw Object.assign(new Error('Identite fournisseur invalide.'), {
      status: 400,
      code: 'invalid_oauth_subject',
    });
  }

  const linked = getUserByOAuth(provider, subject);
  if (linked) {
    audit(linked.id, 'oauth_login', { provider }, ip);
    return linked;
  }

  const mail = email ? normalizeEmail(email) : '';
  const verified = emailVerified === true || emailVerified === 'true';

  if (verified && mail) {
    const existing = getUserByEmail(mail);
    if (existing) {
      linkOAuthAccount(provider, subject, existing.id, mail);
      audit(existing.id, 'oauth_linked', { provider }, ip);
      return existing;
    }
  }

  const usableMail =
    verified && mail
      ? mail
      : `${provider}.${sha256(String(subject)).slice(0, 16)}@oauth.local`;
  const displayName =
    cleanText(name, 60) ||
    cleanText((verified && mail ? mail.split('@')[0] : '') || 'Athlète', 60) ||
    'Athlète';

  const created = await createUser({
    email: usableMail,
    password: randomToken(32),
    name: displayName,
    phone: null,
    ip,
  });
  db.prepare('UPDATE users SET password_set = 0, updated_at = ? WHERE id = ?').run(now(), created.id);
  linkOAuthAccount(provider, subject, created.id, usableMail);
  audit(created.id, 'oauth_account_created', { provider }, ip);
  return getUserById(created.id);
}

export function setUserPassword(userId, newPasswordHash) {
  db.prepare(
    'UPDATE users SET password_hash = ?, password_set = 1, updated_at = ? WHERE id = ?'
  ).run(newPasswordHash, now(), userId);
}

export function getUserByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email) || null;
}

export function getUserByRefCode(code) {
  return db.prepare('SELECT * FROM users WHERE ref_code = ?').get(code) || null;
}

export function getUserByStripeCustomer(customerId) {
  return db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(customerId) || null;
}

export function getUserByStripeSubscription(subscriptionId) {
  return db.prepare('SELECT * FROM users WHERE stripe_subscription_id = ?').get(subscriptionId) || null;
}

export async function authenticate(email, password) {
  const user = getUserByEmail(email);
  if (!user) return null;
  const ok = await verifyPassword(password, user.password_hash);
  return ok ? user : null;
}

function cookieFlags(req) {
  const secure =
    config.appUrl.startsWith('https://') ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return { secure };
}

function serializeCookie(req, name, value, maxAgeSeconds) {
  const { secure } = cookieFlags(req);
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function createSession(req, res, userId) {
  const token = randomToken(32);
  const id = newId('ses');
  const created = new Date();
  const expires = new Date(created.getTime() + config.sessionDays * 86400_000);
  db.prepare(
    `INSERT INTO login_sessions (id, user_id, token_hash, created_at, expires_at, last_seen, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    userId,
    sha256(token),
    created.toISOString(),
    expires.toISOString(),
    created.toISOString(),
    req.socket?.remoteAddress || null,
    String(req.headers['user-agent'] || '').slice(0, 300)
  );
  // Purge des sessions expirees de cet utilisateur.
  db.prepare('DELETE FROM login_sessions WHERE user_id = ? AND expires_at < ?').run(
    userId,
    created.toISOString()
  );
  const secure = cookieFlags(req).secure;
  res.setHeader('Set-Cookie', serializeCookie(req, SESSION_COOKIE, token, config.sessionDays * 86400));
  return { token, expiresAt: expires.toISOString(), secure };
}

export function destroySession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (token) {
    db.prepare('DELETE FROM login_sessions WHERE token_hash = ?').run(sha256(token));
  }
  res.setHeader('Set-Cookie', serializeCookie(req, SESSION_COOKIE, '', 0));
}

export function currentSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, s.last_seen, u.*
       FROM login_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(sha256(token));
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM login_sessions WHERE id = ?').run(row.session_id);
    return null;
  }
  // Session glissante : rafraichie au maximum une fois par jour.
  if (Date.now() - Date.parse(row.last_seen) > 86400_000) {
    const next = new Date(Date.now() + config.sessionDays * 86400_000).toISOString();
    db.prepare('UPDATE login_sessions SET last_seen = ?, expires_at = ? WHERE id = ?').run(
      now(),
      next,
      row.session_id
    );
  }
  return row;
}

export function requireUser(req) {
  const session = currentSession(req);
  if (!session) return null;
  return session;
}

export function deleteUserSessions(userId, exceptSessionId = null) {
  if (exceptSessionId) {
    db.prepare('DELETE FROM login_sessions WHERE user_id = ? AND id <> ?').run(userId, exceptSessionId);
  } else {
    db.prepare('DELETE FROM login_sessions WHERE user_id = ?').run(userId);
  }
}
