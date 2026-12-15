import { config, PLANS } from './config.js';
import {
  json,
  error,
  readJson,
  readForm,
  readRaw,
  clientIp,
  originAllowed,
  securityHeaders,
  HttpError,
  requestLog,
} from './http-core.js';
import {
  limiter,
  normalizeEmail,
  isValidEmail,
  checkPasswordStrength,
  cleanText,
  safeEqualString,
} from './security.js';
import {
  createUser,
  authenticate,
  loginWithOAuth,
  setUserPassword,
  createSession,
  destroySession,
  currentSession,
  requireUser,
  deleteUserSessions,
  publicUser,
  getUserById,
  getUserByEmail,
} from './auth.js';
import {
  stateView,
  updatePreferences,
  saveConsent,
  recordWorkout,
  applySponsorCode,
  deleteAccount,
  referralStats,
} from './app.js';
import {
  createCheckout,
  createPortal,
  setCancelAtPeriodEnd,
  requestRefund,
  createSandboxCheckout,
  getSandboxCheckout,
  completeSandboxCheckout,
  handleStripeWebhook,
  billingStatus,
} from './billing.js';
import {
  createPaypalCheckout,
  confirmPaypalReturn,
  cancelPaypalSubscription,
  refundPaypal,
  handlePaypalWebhook,
  paypalStatus,
} from './paypal.js';
import { db, audit, transaction } from './db.js';
import {
  createOAuthState,
  verifyOAuthState,
  googleAuthUrl,
  exchangeGoogleCode,
  appleAuthUrl,
  exchangeAppleCode,
  oauthStatus,
} from './oauth.js';

let startedAt = null;

/* ----------------------------- helpers ----------------------------- */

function requireAuth(req) {
  const user = requireUser(req);
  if (!user) throw new HttpError(401, 'not_authenticated', 'Connexion requise.');
  return user;
}

function limitOrThrow(key, max, windowMs) {
  const result = limiter.hit(key, max, windowMs);
  if (!result.allowed) {
    const err = new HttpError(429, 'rate_limited', 'Trop de tentatives. Réessaie dans quelques minutes.');
    err.retryAfter = result.retryAfter;
    throw err;
  }
}

function sessionMeta(req) {
  return {
    ip: clientIp(req),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  };
}

function redirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
  });
  res.end();
}

function oauthFailure(res, provider, reason) {
  redirect(res, `/?auth=${encodeURIComponent(reason)}&provider=${encodeURIComponent(provider)}`);
}

/* ------------------------------ routes ----------------------------- */

const routes = [];

function route(method, path, handler, opts = {}) {
  routes.push({ method, path, handler, ...opts });
}

/* ---- sante & configuration publique ---- */
route('GET', '/api/health', async (req, res) => {
  startedAt ??= Date.now();
  json(res, 200, {
    ok: true,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    env: config.env,
  });
});

route('GET', '/api/config', async (req, res) => {
  json(res, 200, {
    billing: billingStatus(),
    paypal: paypalStatus(),
    plans: {
      avance: { label: PLANS.avance.label, amount: PLANS.avance.amount, currency: 'eur' },
      max: { label: PLANS.max.label, amount: PLANS.max.amount, currency: 'eur' },
    },
    supportEmail: config.supportEmail,
    billingEmail: config.billingEmail,
    companyName: config.companyName,
    appUrl: config.appUrl,
    auth: oauthStatus(),
  });
});

route('POST', '/api/admin/import-database', async (req, res) => {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!config.migrationSecret || !safeEqualString(token, config.migrationSecret)) {
    throw new HttpError(404, 'not_found', 'Ressource inconnue.');
  }
  const body = await readJson(req, 5 * 1024 * 1024);
  const tables = [
    'users',
    'paypal_plans',
    'login_sessions',
    'oauth_accounts',
    'challenge_progress',
    'workouts',
    'referrals',
    'billing_events',
    'sandbox_checkouts',
    'audit_log',
  ];
  if (!body.tables || typeof body.tables !== 'object' || Array.isArray(body.tables)) {
    throw new HttpError(400, 'invalid_import', 'Format de sauvegarde invalide.');
  }
  for (const table of tables) {
    if (!Array.isArray(body.tables[table])) {
      throw new HttpError(400, 'invalid_import', `Table manquante : ${table}.`);
    }
  }
  if (Object.keys(body.tables).some((table) => !tables.includes(table))) {
    throw new HttpError(400, 'invalid_import', 'La sauvegarde contient une table inconnue.');
  }
  const existing = tables.some((table) => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
  if (existing) throw new HttpError(409, 'database_not_empty', 'La base cible contient déjà des données.');

  const imported = {};
  transaction(() => {
    for (const table of tables) {
      imported[table] = body.tables[table].length;
      for (const row of body.tables[table]) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          throw new HttpError(400, 'invalid_import', `Enregistrement invalide dans ${table}.`);
        }
        const columns = Object.keys(row);
        if (!columns.length || columns.some((column) => !/^[a-z][a-z0-9_]*$/.test(column))) {
          throw new HttpError(400, 'invalid_import', `Colonnes invalides dans ${table}.`);
        }
        const placeholders = columns.map(() => '?').join(', ');
        db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`)
          .run(...columns.map((column) => row[column]));
      }
    }
  });
  json(res, 200, { ok: true, imported });
}, { csrfExempt: true, noAuth: true });

/* ---- connexion Google / Apple (OAuth 2.0 / OpenID Connect) ---- */
route('GET', '/api/auth/google/start', async (req, res) => {
  if (!config.google.configured) return oauthFailure(res, 'google', 'unconfigured');
  redirect(res, googleAuthUrl(createOAuthState('google')));
});

route('GET', '/api/auth/google/callback', async (req, res, url) => {
  try {
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (url.searchParams.get('error')) return oauthFailure(res, 'google', 'cancelled');
    if (!verifyOAuthState(state, 'google')) return oauthFailure(res, 'google', 'state');
    if (!code) return oauthFailure(res, 'google', 'error');
    const profile = await exchangeGoogleCode(code);
    const user = await loginWithOAuth({ ...profile, ip: clientIp(req) });
    createSession(req, res, user.id);
    audit(user.id, 'oauth_login_success', { provider: 'google' }, clientIp(req));
    redirect(res, '/?auth=success');
  } catch (err) {
    console.error('[oauth google]', err.message);
    oauthFailure(res, 'google', 'error');
  }
});

route('GET', '/api/auth/apple/start', async (req, res) => {
  if (!config.apple.configured) return oauthFailure(res, 'apple', 'unconfigured');
  redirect(res, appleAuthUrl(createOAuthState('apple')));
});

route(
  'POST',
  '/api/auth/apple/callback',
  async (req, res) => {
    try {
      const form = await readForm(req);
      if (form.get('error')) return oauthFailure(res, 'apple', 'cancelled');
      if (!verifyOAuthState(form.get('state'), 'apple')) return oauthFailure(res, 'apple', 'state');
      const code = form.get('code');
      if (!code) return oauthFailure(res, 'apple', 'error');
      const profile = await exchangeAppleCode(code);
      let name = null;
      try {
        const rawUser = form.get('user');
        const parsed = rawUser ? JSON.parse(rawUser) : null;
        if (parsed?.name) {
          name = [parsed.name.firstName, parsed.name.lastName].filter(Boolean).join(' ');
        }
      } catch {
        name = null;
      }
      const user = await loginWithOAuth({ ...profile, name, ip: clientIp(req) });
      createSession(req, res, user.id);
      audit(user.id, 'oauth_login_success', { provider: 'apple' }, clientIp(req));
      redirect(res, '/?auth=success');
    } catch (err) {
      console.error('[oauth apple]', err.message);
      oauthFailure(res, 'apple', 'error');
    }
  },
  { csrfExempt: true, noAuth: true }
);

/* ---- authentification ---- */
route('POST', '/api/auth/register', async (req, res) => {
  const ip = clientIp(req);
  limitOrThrow(`register:${ip}`, 6, 60 * 60 * 1000);

  const body = await readJson(req);
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');
  const name = cleanText(body.name, 60);
  const phone = cleanText(body.phone, 30) || null;

  if (!isValidEmail(email)) throw new HttpError(400, 'invalid_email', 'Adresse email invalide.');
  if (name.length < 2) throw new HttpError(400, 'invalid_name', 'Indique un prénom d’au moins 2 caractères.');
  const weak = checkPasswordStrength(password);
  if (weak) throw new HttpError(400, 'weak_password', weak);
  if (getUserByEmail(email)) {
    throw new HttpError(409, 'email_taken', 'Un compte existe déjà avec cette adresse email.');
  }
  if (body.acceptTerms !== true) {
    throw new HttpError(400, 'terms_required', 'Les conditions générales doivent être acceptées.');
  }

  const user = await createUser({ email, password, name, phone, ip });
  createSession(req, res, user.id);
  json(res, 201, { user: publicUser(user), state: stateView(user) });
});

route('POST', '/api/auth/login', async (req, res) => {
  const ip = clientIp(req);
  const body = await readJson(req);
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');

  limitOrThrow(`login-ip:${ip}`, 20, 15 * 60 * 1000);
  limitOrThrow(`login-email:${email}`, 8, 15 * 60 * 1000);

  if (!isValidEmail(email) || !password) {
    throw new HttpError(401, 'invalid_credentials', 'Email ou mot de passe incorrect.');
  }

  const user = await authenticate(email, password);
  if (!user) {
    audit(null, 'login_failed', { email }, ip);
    throw new HttpError(401, 'invalid_credentials', 'Email ou mot de passe incorrect.');
  }

  limiter.reset(`login-email:${email}`);
  createSession(req, res, user.id);
  audit(user.id, 'login_success', null, ip);
  json(res, 200, { user: publicUser(user), state: stateView(user) });
});

route('POST', '/api/auth/logout', async (req, res) => {
  const session = currentSession(req);
  if (session) audit(session.id, 'logout', null, clientIp(req));
  destroySession(req, res);
  json(res, 200, { ok: true });
});

route('POST', '/api/auth/password', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`pwd:${user.id}`, 5, 15 * 60 * 1000);
  const body = await readJson(req);
  const current = String(body.currentPassword || '');
  const next = String(body.newPassword || '');
  if (user.password_set) {
    const ok = await authenticate(user.email, current);
    if (!ok) throw new HttpError(403, 'invalid_password', 'Mot de passe actuel incorrect.');
  }
  const weak = checkPasswordStrength(next);
  if (weak) throw new HttpError(400, 'weak_password', weak);
  const { hashPassword } = await import('./security.js');
  setUserPassword(user.id, await hashPassword(next));
  deleteUserSessions(user.id);
  createSession(req, res, user.id);
  audit(user.id, 'password_changed', { initialSet: !user.password_set }, clientIp(req));
  json(res, 200, { ok: true });
});

/* ---- compte & etat ---- */
route('GET', '/api/me', async (req, res) => {
  const user = requireAuth(req);
  json(res, 200, { user: publicUser(user), state: stateView(user) });
});

route('PATCH', '/api/me', async (req, res) => {
  const user = requireAuth(req);
  const body = await readJson(req);
  const sets = [];
  const values = [];
  if (typeof body.name === 'string') {
    const name = cleanText(body.name, 60);
    if (name.length < 2) throw new HttpError(400, 'invalid_name', 'Prénom trop court.');
    sets.push('name = ?');
    values.push(name);
  }
  if (typeof body.phone === 'string' || body.phone === null) {
    sets.push('phone = ?');
    values.push(body.phone ? cleanText(body.phone, 30) : null);
  }
  if (!sets.length) throw new HttpError(400, 'nothing_to_update', 'Aucun champ à mettre à jour.');
  sets.push('updated_at = ?');
  values.push(new Date().toISOString(), user.id);
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  json(res, 200, { user: publicUser(getUserById(user.id)) });
});

route('DELETE', '/api/me', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`delete:${user.id}`, 3, 60 * 60 * 1000);
  const body = await readJson(req);
  if (user.password_set) {
    const ok = await authenticate(user.email, String(body.password || ''));
    if (!ok) throw new HttpError(403, 'invalid_password', 'Mot de passe requis pour supprimer le compte.');
  }
  deleteAccount(user, clientIp(req));
  destroySession(req, res);
  json(res, 200, { ok: true });
});

route('GET', '/api/state', async (req, res) => {
  const user = requireAuth(req);
  json(res, 200, stateView(user));
});

route('PATCH', '/api/state', async (req, res) => {
  const user = requireAuth(req);
  const body = await readJson(req);
  updatePreferences(user, body);
  json(res, 200, stateView(getUserById(user.id)));
});

route('POST', '/api/consent', async (req, res) => {
  const user = requireAuth(req);
  const body = await readJson(req);
  const consent = saveConsent(user, body);
  json(res, 200, { consent });
});

/* ---- seances ---- */
route('POST', '/api/workouts', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`workout:${user.id}`, 90, 60 * 60 * 1000);
  const body = await readJson(req);
  const result = recordWorkout(user, body);
  json(res, 201, { result, state: stateView(getUserById(user.id)) });
});

route('GET', '/api/workouts', async (req, res) => {
  const user = requireAuth(req);
  const rows = db
    .prepare(
      `SELECT id, challenge_id, reps, detail, created_at FROM workouts
       WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`
    )
    .all(user.id);
  json(res, 200, { workouts: rows });
});

/* ---- parrainage ---- */
route('GET', '/api/referral', async (req, res) => {
  const user = requireAuth(req);
  const referrals = db
    .prepare(
      `SELECT r.status, r.created_at, r.converted_at, r.rewarded_at, r.reward_note,
              u.name AS filleul_name
       FROM referrals r JOIN users u ON u.id = r.filleul_id
       WHERE r.sponsor_id = ? ORDER BY r.created_at DESC LIMIT 50`
    )
    .all(user.id);
  json(res, 200, { ...referralStats(user), referrals });
});

route('POST', '/api/referral/apply', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`referral:${user.id}`, 10, 60 * 60 * 1000);
  const body = await readJson(req);
  const result = applySponsorCode(user, body.code);
  json(res, 200, { ...result, state: stateView(getUserById(user.id)) });
});

/* ---- facturation ---- */
route('POST', '/api/billing/checkout', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`checkout:${user.id}`, 15, 60 * 60 * 1000);
  const body = await readJson(req);
  const plan = body.plan;
  if (plan !== 'avance' && plan !== 'max') {
    throw new HttpError(400, 'invalid_plan', 'Offre inconnue.');
  }

  const wantsPaypal = body.provider === 'paypal';

  if (wantsPaypal) {
    if (config.paypal.configured) {
      const session = await createPaypalCheckout(user, plan);
      return json(res, 200, { mode: 'paypal', url: session.url, id: session.id });
    }
    if (config.allowSandboxBilling) {
      const session = createSandboxCheckout(user, plan);
      return json(res, 200, { mode: 'sandbox', url: session.url });
    }
    throw new HttpError(
      503,
      'paypal_not_configured',
      'PayPal n’est pas encore activé. Ajoute PAYPAL_CLIENT_ID et PAYPAL_CLIENT_SECRET dans le fichier .env.'
    );
  }

  if (config.stripe.configured) {
    const session = await createCheckout(user, plan);
    return json(res, 200, { mode: 'stripe', url: session.url, id: session.id });
  }
  if (config.paypal.configured) {
    const session = await createPaypalCheckout(user, plan);
    return json(res, 200, { mode: 'paypal', url: session.url, id: session.id });
  }
  if (config.allowSandboxBilling) {
    const session = createSandboxCheckout(user, plan);
    return json(res, 200, { mode: 'sandbox', url: session.url });
  }
  throw new HttpError(
    503,
    'billing_not_configured',
    'Le paiement n’est pas encore activé. Ajoute une clé Stripe ou PayPal dans le fichier .env pour encaisser de vrais abonnements.'
  );
});

route('POST', '/api/billing/portal', async (req, res) => {
  const user = requireAuth(req);
  if (user.billing_provider === 'sandbox' || !config.stripe.configured) {
    return json(res, 200, { mode: 'sandbox', url: null });
  }
  const session = await createPortal(user);
  json(res, 200, { mode: 'stripe', url: session.url });
});

route('POST', '/api/billing/cancel', async (req, res) => {
  const user = requireAuth(req);
  const body = await readJson(req);
  const cancel = body.cancel !== false;
  if (user.billing_provider === 'paypal' && user.paypal_subscription_id) {
    if (!cancel) {
      throw new HttpError(
        409,
        'paypal_cannot_resume',
        'Un abonnement PayPal annulé ne peut pas être réactivé. Souscris à nouveau depuis l’onglet Offres.'
      );
    }
    const result = await cancelPaypalSubscription(user);
    return json(res, 200, { ...result, state: stateView(getUserById(user.id)) });
  }
  const result = await setCancelAtPeriodEnd(user, cancel);
  json(res, 200, { ...result, state: stateView(getUserById(user.id)) });
});

route('POST', '/api/billing/refund', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`refund:${user.id}`, 5, 60 * 60 * 1000);
  const result =
    user.billing_provider === 'paypal' ? await refundPaypal(user) : await requestRefund(user);
  json(res, 200, { ...result, state: stateView(getUserById(user.id)) });
});

route('GET', '/api/billing/sandbox', async (req, res, url) => {
  const user = requireAuth(req);
  const info = getSandboxCheckout(url.searchParams.get('token'), user);
  json(res, 200, { ...info, sandbox: true, email: user.email });
});

route('POST', '/api/billing/sandbox/complete', async (req, res) => {
  const user = requireAuth(req);
  limitOrThrow(`sandbox:${user.id}`, 10, 60 * 60 * 1000);
  const body = await readJson(req);
  if (!config.allowSandboxBilling) {
    throw new HttpError(403, 'sandbox_disabled', 'Le mode paiement test est désactivé.');
  }
  if (body.acceptTerms !== true) {
    throw new HttpError(400, 'terms_required', 'Les conditions générales doivent être acceptées.');
  }
  const result = completeSandboxCheckout(String(body.token || ''), user);
  json(res, 200, { ...result, state: stateView(getUserById(user.id)) });
});

/* ---- webhook Stripe ---- */
route('POST', '/api/webhooks/stripe', async (req, res) => {
  const raw = await readRaw(req, 1024 * 1024);
  const result = await handleStripeWebhook(raw, req.headers['stripe-signature']);
  json(res, 200, result);
}, { csrfExempt: true, noAuth: true });

/* ---- PayPal : retour apres approbation de l'abonnement ---- */
route('GET', '/api/billing/paypal/return', async (req, res, url) => {
  try {
    const user = requireAuth(req);
    const result = await confirmPaypalReturn(user, url.searchParams.get('subscription_id'));
    redirect(
      res,
      result.activated ? '/?billing=success&provider=paypal' : '/?billing=pending&provider=paypal'
    );
  } catch (err) {
    console.error('[paypal return]', err.message);
    redirect(res, '/?billing=error&provider=paypal');
  }
});

route('GET', '/api/billing/paypal/cancel', async (req, res) => {
  redirect(res, '/?billing=cancel&provider=paypal');
}, { noAuth: true });

/* ---- webhook PayPal ---- */
route('POST', '/api/billing/paypal/webhook', async (req, res) => {
  const raw = await readRaw(req, 1024 * 1024);
  const result = await handlePaypalWebhook(req.headers, raw);
  json(res, 200, result);
}, { csrfExempt: true, noAuth: true });

/* ------------------------------ API ---------------------------- */

export async function handleApiRequest(req, res, url) {
  const started = Date.now();
  securityHeaders(res);
  const pathname = url.pathname;
  // Preflight (l'app est servie depuis la meme origine, mais on reste propre).
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': config.appUrl,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }

  res.setHeader('Cache-Control', 'no-store');
  const match = routes.find((r) => r.method === req.method && r.path === pathname);

  if (!match) {
    const otherMethod = routes.find((r) => r.path === pathname);
    return error(
      res,
      otherMethod ? 405 : 404,
      otherMethod ? 'method_not_allowed' : 'not_found',
      otherMethod ? 'Méthode HTTP non autorisée.' : 'Ressource inconnue.'
    );
  }

  try {
    if (!match.csrfExempt && req.method !== 'GET') {
      if (!originAllowed(req)) {
        throw new HttpError(403, 'csrf_blocked', 'Requête refusée (origine non autorisée).');
      }
    }
    limitOrThrow(`api:${clientIp(req)}`, 600, 60 * 1000);
    await match.handler(req, res, url);
  } catch (err) {
    const status = err.status || 500;
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    if (status >= 500) console.error('[api]', req.method, pathname, err);
    if (!res.writableEnded) {
      error(
        res,
        status,
        err.code || 'internal_error',
        status >= 500 && !err.code ? 'Erreur interne. Réessaie plus tard.' : err.message,
        err.details
      );
    }
  }
  requestLog(req, res, started);
}

