import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(fileURLToPath(import.meta.url)).replace(/[\\/]src$/, '');
const ENV_FILE = join(ROOT, '.env');

/* Petit parseur .env (aucune dependance). Les variables deja definies dans
   l'environnement ont la priorite sur le fichier. */
function loadEnvFile() {
  if (!existsSync(ENV_FILE)) return;
  const raw = readFileSync(ENV_FILE, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const key = t.slice(0, i).trim();
    let val = t.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnvFile();

const bool = (v, fallback = false) => {
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
};
const int = (v, fallback) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
};

/* La cle privee Apple peut etre fournie brute (avec \n echappes) ou en base64. */
function normalizeKey(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.includes('BEGIN PRIVATE KEY')) return value.replace(/\\n/g, '\n');
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    return decoded.includes('BEGIN PRIVATE KEY') ? decoded : '';
  } catch {
    return '';
  }
}

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '127.0.0.1',
  /* URL publique utilisee pour les redirections Stripe et la verification d'origine. */
  appUrl: (process.env.APP_URL || `http://localhost:${int(process.env.PORT, 3000)}`).replace(/\/+$/, ''),
  dbFile: process.env.DB_FILE ? join(ROOT, process.env.DB_FILE) : join(ROOT, 'data', 'pousse-encore.db'),
  sessionDays: int(process.env.SESSION_DAYS, 30),
  trustProxy: bool(process.env.TRUST_PROXY, false),

  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    priceAvance: process.env.STRIPE_PRICE_AVANCE || '',
    priceMax: process.env.STRIPE_PRICE_MAX || '',
    get configured() {
      return Boolean(this.secretKey);
    },
  },

  /* PayPal : abonnements recurrents via l'API REST v1 (aucune dependance).
     PAYPAL_MODE = sandbox (defaut) ou live. */
  paypal: {
    clientId: process.env.PAYPAL_CLIENT_ID || '',
    clientSecret: process.env.PAYPAL_CLIENT_SECRET || '',
    mode: String(process.env.PAYPAL_MODE || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox',
    webhookId: process.env.PAYPAL_WEBHOOK_ID || '',
    get configured() {
      return Boolean(this.clientId && this.clientSecret);
    },
    get apiBase() {
      return this.mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
    },
  },

  /* Mode caisse d'essai : permet de derouler tout le parcours d'abonnement
     sans cle Stripe. Toujours affiche comme "test" dans l'interface. */
  allowSandboxBilling: bool(process.env.ALLOW_SANDBOX_BILLING, false),

  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    get configured() {
      return Boolean(this.clientId && this.clientSecret);
    },
  },

  apple: {
    clientId: process.env.APPLE_CLIENT_ID || '',
    teamId: process.env.APPLE_TEAM_ID || '',
    keyId: process.env.APPLE_KEY_ID || '',
    privateKey: normalizeKey(process.env.APPLE_PRIVATE_KEY || ''),
    get configured() {
      return Boolean(this.clientId && this.teamId && this.keyId && this.privateKey);
    },
  },

  supportEmail: process.env.SUPPORT_EMAIL || 'support@pousse-encore.example',
  billingEmail: process.env.BILLING_EMAIL || 'billing@pousse-encore.example',
  companyName: process.env.COMPANY_NAME || 'Pousse Encore SAS',
  isProduction: (process.env.NODE_ENV || 'development') === 'production',
};

export const PLANS = {
  base: {
    id: 'base',
    name: 'Base',
    amount: 0,
    currency: 'eur',
    interval: null,
  },
  avance: {
    id: 'avance',
    name: 'Avance',
    label: 'Avancé',
    amount: 999,
    currency: 'eur',
    interval: 'month',
  },
  max: {
    id: 'max',
    name: 'Max',
    label: 'Max',
    amount: 1999,
    currency: 'eur',
    interval: 'month',
  },
};

export function planByStripePrice(priceId) {
  if (!priceId) return null;
  if (config.stripe.priceAvance && priceId === config.stripe.priceAvance) return 'avance';
  if (config.stripe.priceMax && priceId === config.stripe.priceMax) return 'max';
  return null;
}
