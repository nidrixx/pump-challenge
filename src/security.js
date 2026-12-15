import {
  scrypt as scryptCb,
  randomBytes,
  timingSafeEqual,
  createHash,
  createHmac,
} from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    const key = await scrypt(password.normalize('NFKC'), salt, expected.length, {
      N,
      r,
      p,
      maxmem: 64 * 1024 * 1024,
    });
    return key.length === expected.length && timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

/* Hash factice : evite de reveler si un email existe via le temps de reponse. */
export const DUMMY_HASH =
  'scrypt$16384$8$1$YWJjZGVmZ2hpamtsbW5vcA==$' +
  'Zb3v1n0M2m7M2s0iKQ0v7Gk6bWq4x0jG3S0bV1jU0n0K2lJm8fR9pXc2bS7oQ1wE4tY6uI8oP0aS3dF5gH7jK9lM2nB4v';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export function hmacSha256(secret, payload) {
  return createHmac('sha256', secret).update(payload).digest();
}

export function safeEqualString(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Limiteur de debit en memoire (fenetre glissante).
 * Suffisant pour un deploiement mono-instance ; remplacer par Redis si scale.
 */
class RateLimiter {
  constructor() {
    this.buckets = new Map();
    this.hits = 0;
  }

  hit(key, limit, windowMs) {
    const now = Date.now();
    this.hits += 1;
    if (this.hits % 1000 === 0) this.cleanup();
    const arr = this.buckets.get(key) || [];
    const fresh = arr.filter((t) => now - t < windowMs);
    fresh.push(now);
    this.buckets.set(key, fresh);
    return {
      allowed: fresh.length <= limit,
      remaining: Math.max(0, limit - fresh.length),
      retryAfter: fresh.length > limit ? Math.ceil((fresh[0] + windowMs - now) / 1000) : 0,
    };
  }

  reset(key) {
    this.buckets.delete(key);
  }

  cleanup() {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [key, arr] of this.buckets) {
      if (!arr.length || arr[arr.length - 1] < cutoff) this.buckets.delete(key);
    }
  }
}

export const limiter = new RateLimiter();

const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'motdepasse', 'azerty123', 'qwerty123',
  '123456789', '1234567890', 'pompes365', 'pousseencore', 'iloveyou',
]);

export function checkPasswordStrength(password) {
  const pwd = String(password || '');
  if (pwd.length < 10) return 'Le mot de passe doit contenir au moins 10 caractères.';
  if (pwd.length > 200) return 'Le mot de passe est trop long (200 caractères maximum).';
  if (!/[a-zA-Z]/.test(pwd) || !/[0-9]/.test(pwd)) {
    return 'Le mot de passe doit contenir au moins une lettre et un chiffre.';
  }
  if (COMMON_PASSWORDS.has(pwd.toLowerCase())) return 'Ce mot de passe est trop courant.';
  return null;
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function isValidEmail(email) {
  if (email.length < 6 || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(email);
}

export function cleanText(value, max = 120) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);
}
