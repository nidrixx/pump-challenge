import { db, now, newId, audit } from './db.js';
import { config, PLANS, planByStripePrice } from './config.js';
import { effectivePlan, getUserById, getUserByStripeCustomer } from './auth.js';
import { randomToken, sha256, hmacSha256, safeEqualString } from './security.js';

const STRIPE_API = 'https://api.stripe.com/v1';

class StripeError extends Error {
  constructor(status, payload) {
    super(payload?.error?.message || `Erreur Stripe (${status})`);
    this.status = status;
    this.code = payload?.error?.code || 'stripe_error';
    this.type = payload?.error?.type;
  }
}

function encode(obj, prefix = '', out = new URLSearchParams()) {
  if (obj === undefined || obj === null) return out;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => encode(v, `${prefix}[${i}]`, out));
    return out;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      encode(v, prefix ? `${prefix}[${k}]` : k, out);
    }
    return out;
  }
  out.append(prefix, String(obj));
  return out;
}

async function stripeRequest(method, path, params) {
  if (!config.stripe.configured) {
    throw Object.assign(new Error('Stripe n’est pas configuré (STRIPE_SECRET_KEY manquante).'), {
      status: 503,
      code: 'billing_not_configured',
    });
  }
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${config.stripe.secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
      'User-Agent': 'pousse-encore/1.0',
    },
  };
  if (params && method !== 'GET') init.body = encode(params).toString();
  const url = method === 'GET' && params ? `${STRIPE_API}${path}?${encode(params)}` : `${STRIPE_API}${path}`;
  const res = await fetch(url, init);
  const text = await res.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { error: { message: text } };
  }
  if (!res.ok) {
    console.error('[stripe]', res.status, payload?.error?.message);
    throw new StripeError(res.status, payload);
  }
  return payload;
}

const idOf = (value) => (value && typeof value === 'object' ? value.id : value) || null;

function subscriptionPeriodEnd(sub) {
  return sub?.current_period_end
    ? new Date(sub.current_period_end * 1000).toISOString()
    : sub?.items?.data?.[0]?.current_period_end
      ? new Date(sub.items.data[0].current_period_end * 1000).toISOString()
      : null;
}

function subscriptionPlan(sub) {
  const fromMeta = sub?.metadata?.plan;
  if (fromMeta === 'avance' || fromMeta === 'max') return fromMeta;
  const priceId = sub?.items?.data?.[0]?.price?.id;
  return planByStripePrice(priceId) || null;
}

function priceLine(planId) {
  const plan = PLANS[planId];
  const priceId = planId === 'max' ? config.stripe.priceMax : config.stripe.priceAvance;
  if (priceId) return { price: priceId };
  return {
    price_data: {
      currency: plan.currency,
      unit_amount: plan.amount,
      recurring: { interval: plan.interval },
      product_data: {
        name: `POUSSE. ENCORE. — offre ${plan.label}`,
        description: 'Abonnement mensuel sans engagement, résiliable à tout moment.',
      },
    },
  };
}

export async function ensureCustomer(user) {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripeRequest('POST', '/customers', {
    email: user.email,
    name: user.name,
    metadata: { user_id: user.id },
    preferred_locales: ['fr'],
  });
  db.prepare('UPDATE users SET stripe_customer_id = ?, updated_at = ? WHERE id = ?').run(
    customer.id,
    now(),
    user.id
  );
  audit(user.id, 'stripe_customer_created', { customerId: customer.id });
  return customer.id;
}

export async function createCheckout(user, planId) {
  if (!PLANS[planId] || planId === 'base') {
    throw Object.assign(new Error('Offre inconnue.'), { status: 400, code: 'invalid_plan' });
  }
  const customer = await ensureCustomer(user);
  const session = await stripeRequest('POST', '/checkout/sessions', {
    mode: 'subscription',
    customer,
    client_reference_id: user.id,
    locale: 'fr',
    line_items: [priceLine(planId)],
    success_url: `${config.appUrl}/?billing=success`,
    cancel_url: `${config.appUrl}/?billing=cancel`,
    allow_promotion_codes: false,
    billing_address_collection: 'auto',
    customer_update: { address: 'auto', name: 'auto' },
    metadata: { user_id: user.id, plan: planId },
    subscription_data: {
      metadata: { user_id: user.id, plan: planId },
    },
  });
  audit(user.id, 'checkout_created', { plan: planId, sessionId: session.id });
  return { url: session.url, id: session.id };
}

export async function createPortal(user) {
  if (!user.stripe_customer_id) {
    throw Object.assign(new Error('Aucun client de facturation associé à ce compte.'), {
      status: 409,
      code: 'no_billing_customer',
    });
  }
  const session = await stripeRequest('POST', '/billing_portal/sessions', {
    customer: user.stripe_customer_id,
    return_url: `${config.appUrl}/?billing=portal`,
    locale: 'fr',
  });
  return { url: session.url };
}

export async function setCancelAtPeriodEnd(user, cancel) {
  if (user.billing_provider === 'sandbox' || !user.stripe_subscription_id) {
    return setSandboxCancel(user, cancel);
  }
  const sub = await stripeRequest('POST', `/subscriptions/${encodeURIComponent(user.stripe_subscription_id)}`, {
    cancel_at_period_end: Boolean(cancel),
    proration_behavior: 'none',
  });
  applySubscriptionToUser(user.id, sub);
  return { ok: true, cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end) };
}

export async function requestRefund(user) {
  const started = user.subscribed_at ? Date.parse(user.subscribed_at) : 0;
  if (!started) {
    throw Object.assign(new Error('Aucun abonnement payant à rembourser.'), {
      status: 409,
      code: 'no_subscription',
    });
  }
  if (Date.now() - started > 14 * 86400_000) {
    throw Object.assign(new Error('Le délai de rétractation de 14 jours est dépassé.'), {
      status: 409,
      code: 'refund_window_closed',
    });
  }
  if (user.refunded_at) {
    throw Object.assign(new Error('Ce paiement a déjà été remboursé.'), {
      status: 409,
      code: 'already_refunded',
    });
  }

  let refundId = null;
  if (user.billing_provider === 'stripe') {
    let invoice = null;
    if (user.last_invoice_id) {
      invoice = await stripeRequest('GET', `/invoices/${encodeURIComponent(user.last_invoice_id)}`);
    } else if (user.stripe_customer_id) {
      const list = await stripeRequest('GET', '/invoices', {
        customer: user.stripe_customer_id,
        limit: 1,
      });
      invoice = list.data?.[0] || null;
    }
    const paymentIntent = idOf(invoice?.payment_intent);
    if (!paymentIntent) {
      throw Object.assign(new Error('Aucun paiement par carte retrouvé pour cet abonnement.'), {
        status: 409,
        code: 'no_charge',
      });
    }
    const refund = await stripeRequest('POST', '/refunds', {
      payment_intent: paymentIntent,
      reason: 'requested_by_customer',
      metadata: { user_id: user.id, motive: 'retractation_14_jours' },
    });
    refundId = refund.id;
    if (user.stripe_subscription_id) {
      try {
        await stripeRequest('DELETE', `/subscriptions/${encodeURIComponent(user.stripe_subscription_id)}`);
      } catch (err) {
        console.error('[stripe] cancel after refund', err.message);
      }
    }
  }

  const ts = now();
  db.prepare(
    `UPDATE users SET
       refund_requested_at = COALESCE(refund_requested_at, ?),
       refunded_at = ?,
       plan_status = 'refunded',
       cancel_at_period_end = 1,
       current_period_end = ?,
       updated_at = ?
     WHERE id = ?`
  ).run(ts, ts, ts, ts, user.id);

  revokeReferralRewardForFilleul(user.id, 'remboursement du filleul');
  audit(user.id, 'refund_completed', { refundId, provider: user.billing_provider });
  return { ok: true, refundId, provider: user.billing_provider || 'sandbox' };
}

/* ------------------------------------------------------------------ */
/*  Mode caisse d'essai (sans cle Stripe)                              */
/* ------------------------------------------------------------------ */

export function createSandboxCheckout(user, planId) {
  if (!PLANS[planId] || planId === 'base') {
    throw Object.assign(new Error('Offre inconnue.'), { status: 400, code: 'invalid_plan' });
  }
  const token = randomToken(24);
  const id = newId('sbx');
  const ts = new Date();
  const expires = new Date(ts.getTime() + 30 * 60_000);
  db.prepare(
    `INSERT INTO sandbox_checkouts (id, user_id, plan, token_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, user.id, planId, sha256(token), ts.toISOString(), expires.toISOString());
  audit(user.id, 'sandbox_checkout_created', { plan: planId });
  return { url: `/paiement-test.html?token=${encodeURIComponent(token)}` };
}

export function getSandboxCheckout(token, user) {
  const row = db
    .prepare('SELECT * FROM sandbox_checkouts WHERE token_hash = ?')
    .get(sha256(String(token || '')));
  if (!row || row.user_id !== user.id) {
    throw Object.assign(new Error('Lien de paiement test invalide.'), { status: 404, code: 'invalid_checkout' });
  }
  if (row.consumed_at) {
    throw Object.assign(new Error('Ce paiement test a déjà été utilisé.'), { status: 409, code: 'already_used' });
  }
  if (Date.parse(row.expires_at) < Date.now()) {
    throw Object.assign(new Error('Lien de paiement test expiré.'), { status: 410, code: 'expired' });
  }
  return { plan: row.plan, planName: PLANS[row.plan].label, amount: PLANS[row.plan].amount };
}

export function completeSandboxCheckout(token, user) {
  const info = getSandboxCheckout(token, user);
  const ts = now();
  const row = db.prepare('SELECT * FROM sandbox_checkouts WHERE token_hash = ?').get(sha256(String(token)));
  db.prepare('UPDATE sandbox_checkouts SET consumed_at = ? WHERE id = ?').run(ts, row.id);

  const periodEnd = new Date(Date.now() + 30 * 86400_000).toISOString();
  db.prepare(
    `UPDATE users SET
       plan = ?, plan_status = 'active', billing_provider = 'sandbox',
       subscribed_at = ?, current_period_end = ?, cancel_at_period_end = 0,
       refunded_at = NULL, refund_requested_at = NULL, stripe_subscription_id = NULL,
       updated_at = ?
     WHERE id = ?`
  ).run(info.plan, ts, periodEnd, ts, user.id);

  const invoiceId = `sbx_inv_${newId('inv').slice(4)}`;
  db.prepare('UPDATE users SET last_invoice_id = ? WHERE id = ?').run(invoiceId, user.id);
  qualifyReferral(user.id, invoiceId, 1);
  audit(user.id, 'sandbox_subscription_activated', { plan: info.plan });
  return { ok: true, plan: info.plan, currentPeriodEnd: periodEnd };
}

function setSandboxCancel(user, cancel) {
  if (!user.plan || user.plan === 'base') {
    throw Object.assign(new Error('Aucun abonnement actif.'), { status: 409, code: 'no_subscription' });
  }
  db.prepare(
    `UPDATE users SET cancel_at_period_end = ?, plan_status = ?, updated_at = ? WHERE id = ?`
  ).run(cancel ? 1 : 0, cancel ? 'canceled' : 'active', now(), user.id);
  audit(user.id, cancel ? 'subscription_cancelled' : 'subscription_resumed', { plan: user.plan });
  return { ok: true, cancelAtPeriodEnd: Boolean(cancel) };
}

/* ------------------------------------------------------------------ */
/*  Parrainage (source de verite serveur)                              */
/* ------------------------------------------------------------------ */

const REWARD_AMOUNT = PLANS.max.amount;

function addSandboxCredit(userId, months) {
  const user = getUserById(userId);
  if (!user?.current_period_end) return null;
  const base = Math.max(Date.now(), Date.parse(user.current_period_end));
  const next = new Date(base + months * 30 * 86400_000).toISOString();
  db.prepare('UPDATE users SET current_period_end = ?, updated_at = ? WHERE id = ?').run(next, now(), userId);
  return next;
}

async function creditStripeCustomer(user, amountCents, description) {
  if (!user.stripe_customer_id) return null;
  const tx = await stripeRequest('POST', `/customers/${encodeURIComponent(user.stripe_customer_id)}/balance_transactions`, {
    amount: -Math.abs(amountCents),
    currency: 'eur',
    description,
    metadata: { user_id: user.id, type: 'referral_reward' },
  });
  return tx.id;
}

/**
 * A appeler sur une facture payee du filleul.
 * Regles : filleul en offre Avancé, premier paiement reel, code deja applique,
 * parrain en offre Max au moment de la conversion, un seul filleul par code.
 */
export async function qualifyReferral(filleulId, invoiceId, amountPaid) {
  const referral = db.prepare('SELECT * FROM referrals WHERE filleul_id = ?').get(filleulId);
  if (!referral || referral.status !== 'pending') return null;
  const filleul = getUserById(filleulId);
  if (!filleul) return null;
  if (effectivePlan(filleul) !== 'avance' || amountPaid <= 0) return null;

  const ts = now();
  db.prepare(
    `UPDATE referrals SET status = 'qualified', converted_at = ?, stripe_invoice_id = ? WHERE id = ?`
  ).run(ts, invoiceId || null, referral.id);
  db.prepare('UPDATE users SET ref_used = 1, updated_at = ? WHERE id = ?').run(ts, filleulId);

  const sponsor = getUserById(referral.sponsor_id);
  if (!sponsor) return { status: 'qualified' };
  if (effectivePlan(sponsor) !== 'max') {
    db.prepare('UPDATE referrals SET reward_note = ? WHERE id = ?').run(
      'Parrain non éligible (offre Max requise au moment de la conversion).',
      referral.id
    );
    audit(sponsor.id, 'referral_not_eligible', { filleulId, sponsorPlan: effectivePlan(sponsor) });
    return { status: 'qualified', rewarded: false };
  }

  let note = null;
  try {
    if (sponsor.billing_provider === 'sandbox') {
      const end = addSandboxCredit(sponsor.id, 1);
      note = `1 mois Max offert (crédit test, jusqu'au ${end}).`;
    } else {
      const txId = await creditStripeCustomer(
        sponsor,
        REWARD_AMOUNT,
        `Parrainage : 1 mois Max offert (filleul ${filleul.email})`
      );
      note = `Crédit de ${(REWARD_AMOUNT / 100).toFixed(2)} € appliqué sur la prochaine facture (${txId}).`;
    }
    db.prepare(
      `UPDATE referrals SET status = 'rewarded', rewarded_at = ?, reward_note = ? WHERE id = ?`
    ).run(now(), note, referral.id);
    db.prepare('UPDATE users SET ref_rewarded_at = ?, updated_at = ? WHERE id = ?').run(
      now(),
      now(),
      sponsor.id
    );
    audit(sponsor.id, 'referral_rewarded', { filleulId, note });
    return { status: 'rewarded', rewarded: true };
  } catch (err) {
    console.error('[referral] reward failed', err.message);
    db.prepare('UPDATE referrals SET reward_note = ? WHERE id = ?').run(
      `Récompense en échec : ${err.message}`,
      referral.id
    );
    return { status: 'qualified', rewarded: false, error: err.message };
  }
}

export function revokeReferralRewardForFilleul(filleulId, reason) {
  const referral = db.prepare('SELECT * FROM referrals WHERE filleul_id = ?').get(filleulId);
  if (!referral || !['qualified', 'rewarded'].includes(referral.status)) return;
  const ts = now();
  db.prepare(
    `UPDATE referrals SET status = 'revoked', revoked_at = ?, reward_note = ? WHERE id = ?`
  ).run(ts, `Récompense révoquée : ${reason}.`, referral.id);
  if (referral.status === 'rewarded') {
    db.prepare('UPDATE users SET ref_rewarded_at = NULL, updated_at = ? WHERE id = ?').run(
      ts,
      referral.sponsor_id
    );
    audit(referral.sponsor_id, 'referral_reward_revoked', { filleulId, reason });
  }
}

/* ------------------------------------------------------------------ */
/*  Webhooks Stripe                                                    */
/* ------------------------------------------------------------------ */

export function verifyWebhookSignature(rawBody, signatureHeader) {
  if (!config.stripe.webhookSecret) {
    throw Object.assign(new Error('STRIPE_WEBHOOK_SECRET manquante : webhook refusé.'), {
      status: 503,
      code: 'webhook_not_configured',
    });
  }
  const header = String(signatureHeader || '');
  const parts = header.split(',').map((p) => p.trim());
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const [k, v] = part.split('=');
    if (k === 't') timestamp = v;
    if (k === 'v1') signatures.push(v);
  }
  if (!timestamp || !signatures.length) {
    throw Object.assign(new Error('Signature Stripe manquante.'), { status: 400, code: 'invalid_signature' });
  }
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
    throw Object.assign(new Error('Signature Stripe expirée.'), { status: 400, code: 'expired_signature' });
  }
  const expected = hmacSha256(config.stripe.webhookSecret, `${timestamp}.${rawBody.toString('utf8')}`).toString('hex');
  const valid = signatures.some((sig) => safeEqualString(sig, expected));
  if (!valid) {
    throw Object.assign(new Error('Signature Stripe invalide.'), { status: 400, code: 'invalid_signature' });
  }
}

function applySubscriptionToUser(userId, sub) {
  const plan = subscriptionPlan(sub) || null;
  const status = sub.status === 'active' || sub.status === 'trialing' ? 'active' : sub.status;
  const periodEnd = subscriptionPeriodEnd(sub);
  db.prepare(
    `UPDATE users SET
       plan = COALESCE(?, plan),
       plan_status = ?,
       billing_provider = 'stripe',
       stripe_customer_id = COALESCE(?, stripe_customer_id),
       stripe_subscription_id = ?,
       current_period_end = COALESCE(?, current_period_end),
       cancel_at_period_end = ?,
       subscribed_at = COALESCE(subscribed_at, ?),
       updated_at = ?
     WHERE id = ?`
  ).run(
    plan,
    status,
    idOf(sub.customer),
    sub.id,
    periodEnd,
    sub.cancel_at_period_end ? 1 : 0,
    new Date((sub.start_date || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    now(),
    userId
  );
  if (plan === 'base') {
    db.prepare('UPDATE users SET current_period_end = ?, updated_at = ? WHERE id = ?').run(now(), now(), userId);
  }
}

function findUserForObject(obj) {
  const customerId = idOf(obj.customer);
  if (customerId) {
    const byCustomer = getUserByStripeCustomer(customerId);
    if (byCustomer) return byCustomer;
  }
  const userId = obj.metadata?.user_id || obj.client_reference_id;
  if (userId) return getUserById(userId);
  const subId = idOf(obj.subscription);
  if (subId) {
    const bySub = db.prepare('SELECT * FROM users WHERE stripe_subscription_id = ?').get(subId);
    if (bySub) return bySub;
  }
  return null;
}

async function handleEvent(event) {
  const type = event.type;
  const obj = event.data?.object || {};
  const user = findUserForObject(obj);

  switch (type) {
    case 'checkout.session.completed': {
      if (!user) break;
      const subId = idOf(obj.subscription);
      db.prepare(
        `UPDATE users SET stripe_customer_id = COALESCE(?, stripe_customer_id),
           stripe_subscription_id = COALESCE(?, stripe_subscription_id),
           plan_status = CASE WHEN plan_status = 'none' THEN 'incomplete' ELSE plan_status END,
           updated_at = ? WHERE id = ?`
      ).run(idOf(obj.customer), subId, now(), user.id);
      audit(user.id, 'checkout_completed', { sessionId: obj.id, plan: obj.metadata?.plan });
      if (subId) {
        try {
          const sub = await stripeRequest('GET', `/subscriptions/${encodeURIComponent(subId)}`);
          applySubscriptionToUser(user.id, sub);
        } catch (err) {
          console.error('[stripe] fetch subscription', err.message);
        }
      }
      break;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      if (!user) break;
      applySubscriptionToUser(user.id, obj);
      audit(user.id, 'subscription_updated', { status: obj.status, cancelAtPeriodEnd: obj.cancel_at_period_end });
      break;
    }

    case 'customer.subscription.deleted': {
      if (!user) break;
      db.prepare(
        `UPDATE users SET plan_status = 'canceled', cancel_at_period_end = 1,
           current_period_end = COALESCE(?, current_period_end), updated_at = ? WHERE id = ?`
      ).run(subscriptionPeriodEnd(obj), now(), user.id);
      audit(user.id, 'subscription_deleted', { subscriptionId: obj.id });
      break;
    }

    case 'invoice.paid': {
      if (!user) break;
      const subId = idOf(obj.subscription);
      let plan = subId
        ? (db.prepare('SELECT plan FROM users WHERE id = ?').get(user.id)?.plan || null)
        : null;
      if (subId) {
        try {
          const sub = await stripeRequest('GET', `/subscriptions/${encodeURIComponent(subId)}`);
          applySubscriptionToUser(user.id, sub);
          plan = subscriptionPlan(sub) || plan;
        } catch (err) {
          console.error('[stripe] invoice subscription fetch', err.message);
        }
      }
      const periodEnd = obj.lines?.data?.[0]?.period?.end
        ? new Date(obj.lines.data[0].period.end * 1000).toISOString()
        : null;
      db.prepare(
        `UPDATE users SET plan_status = 'active',
           current_period_end = COALESCE(?, current_period_end),
           last_invoice_id = ?, subscribed_at = COALESCE(subscribed_at, ?),
           billing_provider = 'stripe', updated_at = ?
         WHERE id = ?`
      ).run(periodEnd, obj.id, now(), now(), user.id);
      audit(user.id, 'invoice_paid', { invoiceId: obj.id, amountPaid: obj.amount_paid });
      await qualifyReferral(user.id, obj.id, Number(obj.amount_paid || 0));
      break;
    }

    case 'invoice.payment_failed': {
      if (!user) break;
      db.prepare(`UPDATE users SET plan_status = 'past_due', updated_at = ? WHERE id = ?`).run(now(), user.id);
      audit(user.id, 'invoice_payment_failed', { invoiceId: obj.id });
      break;
    }

    case 'charge.refunded':
    case 'refund.created': {
      const charge = type === 'refund.created' ? null : obj;
      const customerId = idOf(charge?.customer ?? obj.customer);
      const refundedUser = customerId ? getUserByStripeCustomer(customerId) : null;
      if (refundedUser) {
        const fullyRefunded = type === 'charge.refunded' ? obj.refunded === true || obj.amount_refunded >= obj.amount : false;
        if (fullyRefunded) {
          db.prepare(
            `UPDATE users SET refunded_at = COALESCE(refunded_at, ?), plan_status = 'refunded',
               current_period_end = ?, updated_at = ? WHERE id = ?`
          ).run(now(), now(), now(), refundedUser.id);
        }
        revokeReferralRewardForFilleul(refundedUser.id, 'paiement remboursé');
      }
      break;
    }

    default:
      break;
  }
}

export async function handleStripeWebhook(rawBody, signatureHeader) {
  verifyWebhookSignature(rawBody, signatureHeader);
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Payload webhook invalide.'), { status: 400, code: 'invalid_payload' });
  }
  if (!event?.id || !event?.type) {
    throw Object.assign(new Error('Événement Stripe incomplet.'), { status: 400, code: 'invalid_event' });
  }
  const seen = db.prepare('SELECT 1 FROM billing_events WHERE id = ?').get(event.id);
  if (seen) return { received: true, duplicate: true };
  db.prepare('INSERT INTO billing_events (id, type, created_at) VALUES (?, ?, ?)').run(
    event.id,
    event.type,
    now()
  );
  await handleEvent(event);
  return { received: true };
}

export function billingStatus() {
  return {
    stripeConfigured: config.stripe.configured,
    webhookConfigured: Boolean(config.stripe.webhookSecret),
    sandboxEnabled: config.allowSandboxBilling,
    currency: 'eur',
    plans: {
      avance: { amount: PLANS.avance.amount, interval: 'month', label: PLANS.avance.label },
      max: { amount: PLANS.max.amount, interval: 'month', label: PLANS.max.label },
    },
  };
}
