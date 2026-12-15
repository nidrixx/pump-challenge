import {
  randomBytes,
  createHmac,
  timingSafeEqual,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { config } from './config.js';

/* ------------------------------------------------------------------ */
/*  Etat OAuth signe (anti-CSRF, sans cookie cross-site)              */
/* ------------------------------------------------------------------ */

const STATE_TTL_MS = 10 * 60 * 1000;
const nodeStateSecret = typeof WebSocketPair === 'undefined' ? randomBytes(32) : null;

function stateSecret() {
  const secret = config.oauthStateSecret || nodeStateSecret;
  if (!secret) {
    throw new Error('OAUTH_STATE_SECRET is required to enable OAuth.');
  }
  return secret;
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function signState(payload) {
  return createHmac('sha256', stateSecret()).update(payload).digest('base64url');
}

export function createOAuthState(provider) {
  const payload = b64url(
    JSON.stringify({
      p: provider,
      n: randomBytes(12).toString('base64url'),
      t: Date.now(),
    })
  );
  return `${payload}.${signState(payload)}`;
}

export function verifyOAuthState(state, provider) {
  const raw = String(state || '');
  const index = raw.lastIndexOf('.');
  if (index < 1) return false;
  const payload = raw.slice(0, index);
  const signature = raw.slice(index + 1);
  const expected = signState(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.p !== provider) return false;
    if (!Number.isFinite(data.t) || Date.now() - data.t > STATE_TTL_MS) return false;
    return true;
  } catch {
    return false;
  }
}

export function redirectUri(provider) {
  return `${config.appUrl}/api/auth/${provider}/callback`;
}

export function oauthStatus() {
  return {
    google: config.google.configured && Boolean(config.oauthStateSecret || nodeStateSecret),
    apple: config.apple.configured && Boolean(config.oauthStateSecret || nodeStateSecret),
  };
}

/* ------------------------------------------------------------------ */
/*  Google                                                            */
/* ------------------------------------------------------------------ */

export function googleAuthUrl(state) {
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: redirectUri('google'),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    access_type: 'online',
    prompt: 'select_account',
    include_granted_scopes: 'true',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function readJsonResponse(res, label) {
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message = data?.error_description || data?.error || data?.message || text.slice(0, 200);
    throw Object.assign(new Error(`${label} : ${message || res.status}`), {
      status: 502,
      code: 'oauth_provider_error',
    });
  }
  return data;
}

export async function exchangeGoogleCode(code) {
  if (!config.google.configured) {
    throw Object.assign(new Error('Google OAuth non configuré.'), {
      status: 503,
      code: 'oauth_not_configured',
    });
  }
  const body = new URLSearchParams({
    code,
    client_id: config.google.clientId,
    client_secret: config.google.clientSecret,
    redirect_uri: redirectUri('google'),
    grant_type: 'authorization_code',
  });
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  const tokens = await readJsonResponse(tokenRes, 'Google token');
  if (!tokens?.access_token) {
    throw Object.assign(new Error('Google n’a pas renvoyé de jeton.'), {
      status: 502,
      code: 'oauth_no_token',
    });
  }

  const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' },
  });
  const profile = await readJsonResponse(userRes, 'Google profil');
  if (!profile?.sub) {
    throw Object.assign(new Error('Profil Google incomplet.'), {
      status: 502,
      code: 'oauth_no_subject',
    });
  }
  return {
    provider: 'google',
    subject: profile.sub,
    email: profile.email || null,
    name: profile.name || null,
    emailVerified: profile.email_verified === true || profile.email_verified === 'true',
  };
}

/* ------------------------------------------------------------------ */
/*  Apple                                                             */
/* ------------------------------------------------------------------ */

export function appleAuthUrl(state) {
  const params = new URLSearchParams({
    client_id: config.apple.clientId,
    redirect_uri: redirectUri('apple'),
    response_type: 'code',
    scope: 'name email',
    response_mode: 'form_post',
    state,
  });
  return `https://appleid.apple.com/auth/authorize?${params.toString()}`;
}

function appleClientSecret() {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: config.apple.keyId }));
  const payload = b64url(
    JSON.stringify({
      iss: config.apple.teamId,
      iat: nowSeconds,
      exp: nowSeconds + 300,
      aud: 'https://appleid.apple.com',
      sub: config.apple.clientId,
    })
  );
  const signingInput = `${header}.${payload}`;
  const key = createPrivateKey(config.apple.privateKey);
  const signature = cryptoSign('sha256', Buffer.from(signingInput), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${signature.toString('base64url')}`;
}

export async function exchangeAppleCode(code) {
  if (!config.apple.configured) {
    throw Object.assign(new Error('Apple OAuth non configuré.'), {
      status: 503,
      code: 'oauth_not_configured',
    });
  }
  const body = new URLSearchParams({
    client_id: config.apple.clientId,
    client_secret: appleClientSecret(),
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri('apple'),
  });
  const res = await fetch('https://appleid.apple.com/auth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  const tokens = await readJsonResponse(res, 'Apple token');
  if (!tokens?.id_token) {
    throw Object.assign(new Error('Apple n’a pas renvoyé de jeton d’identité.'), {
      status: 502,
      code: 'oauth_no_token',
    });
  }
  return verifyAppleIdToken(tokens.id_token);
}

let appleKeysCache = null;
let appleKeysFetchedAt = 0;

async function appleKeys() {
  if (appleKeysCache && Date.now() - appleKeysFetchedAt < 60 * 60 * 1000) {
    return appleKeysCache;
  }
  const res = await fetch('https://appleid.apple.com/auth/keys', {
    headers: { Accept: 'application/json' },
  });
  const data = await readJsonResponse(res, 'Apple clés');
  appleKeysCache = Array.isArray(data?.keys) ? data.keys : [];
  appleKeysFetchedAt = Date.now();
  return appleKeysCache;
}

export async function verifyAppleIdToken(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) {
    throw Object.assign(new Error('Jeton Apple invalide.'), { status: 400, code: 'invalid_id_token' });
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('Jeton Apple illisible.'), { status: 400, code: 'invalid_id_token' });
  }

  if (header.alg !== 'ES256' || !header.kid) {
    throw Object.assign(new Error('Algorithme Apple inattendu.'), {
      status: 400,
      code: 'invalid_id_token',
    });
  }

  const keys = await appleKeys();
  const jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) {
    throw Object.assign(new Error('Clé Apple introuvable.'), { status: 400, code: 'invalid_id_token' });
  }

  let valid = false;
  try {
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    valid = cryptoVerify(
      'sha256',
      Buffer.from(`${headerPart}.${payloadPart}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signaturePart, 'base64url')
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    throw Object.assign(new Error('Signature Apple invalide.'), {
      status: 400,
      code: 'invalid_id_token',
    });
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (payload.iss !== 'https://appleid.apple.com') {
    throw Object.assign(new Error('Émetteur Apple invalide.'), { status: 400, code: 'invalid_id_token' });
  }
  if (payload.aud !== config.apple.clientId) {
    throw Object.assign(new Error('Audience Apple invalide.'), { status: 400, code: 'invalid_id_token' });
  }
  if (!Number.isFinite(payload.exp) || payload.exp < nowSeconds - 60) {
    throw Object.assign(new Error('Jeton Apple expiré.'), { status: 400, code: 'invalid_id_token' });
  }
  if (!payload.sub) {
    throw Object.assign(new Error('Identité Apple incomplète.'), {
      status: 400,
      code: 'invalid_id_token',
    });
  }

  return {
    provider: 'apple',
    subject: payload.sub,
    email: payload.email || null,
    name: null,
    emailVerified: payload.email_verified === true || payload.email_verified === 'true',
  };
}
