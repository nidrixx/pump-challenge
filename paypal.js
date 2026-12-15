import { db, now, audit } from './db.js';
import { config, PLANS } from './config.js';
import { getUserById } from './auth.js';
import { qualifyReferral, revokeReferralRewardForFilleul } from './billing.js';

/* ------------------------------------------------------------------ */
/*  PayPal — abonnements mensuels via l'API REST v1                    */
/*  Aucune dependance : fetch natif + HTTP Basic.                      */
/* ------------------------------------------------------------------ */

class PayPalError extends Error {
  constructor(status, payload) {
    const detail = payload?.details?.[0]?.issue || payload?.message || `Erreur PayPal (${status})`;
    super(detail);
    this.status = status;
    this.code = 'paypal_error';
  }
}

const notConfigured = () =>
  Object.assign(
    new Error('PayPal n’est pas configuré (PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET manquants).'),
    { status: 503, code: 'paypal_not_configured' }
  );

export const paypalConfigured = () => config.paypal.configured;

/* Jeton OAuth mis en cache jusqu'a expiration. */
let tokenCache = { token: null, expiresAt: 0 };

async function accessToken() {
  if (!config.paypal.configured) throw notConfigured();
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60_000) {
    return tokenCache.token;
  }
  const basic = Buffer.from(
    `${config.paypal.clientId}:${config.paypal.clientSecret}`
  ).toString('base64');
  const res = await fetch(`${config.paypal.apiBase}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: 'grant_type=client_credentials',
  });
  const text = await res.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = {};
  }
  if (!res.ok || !payload.access_token) {
    console.error('[paypal] token', res.status, payload?.error || payload?.message);
    throw Object.assign(new Error('Authentification PayPal refusée.'), {
      status: 502,
      code: 'paypal_auth_failed',
    });
  }
  tokenCache = {
    token: payload.access_token,
    expiresAt: Date.now() + Number(payload.expires_in || 3000) * 1000,
  };
  return tokenCache.token;
}

async function paypalRequest(method, path, body) {
  const token = await accessToken();
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${config.paypal.apiBase}${path}`, init);
  const text = await res.text();
  let payload = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = {};
    }
  }
  if (!res.ok) {
    console.error('[paypal]', res.status, payload?.name, payload?.message);
    throw new PayPalError(res.status, payload);
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/*  Catalogue : un produit + un plan PayPal par offre                  */
/* ------------------------------------------------------------------ */

async function ensurePaypalPlan(planId) {
  const cached = db.prepare('SELECT * FROM paypal_plans WHERE plan = ?').get(planId);
  if (cached) return cached.plan_id;

  const plan = PLANS[planId];
  if (!plan) throw Object.assign(new Error('Offre inconnue.'), { status: 400, code: 'invalid_plan' });

  const product = await paypalRequest('POST', '/v1/catalogs/products', {
    name: `POUSSE. ENCORE. ${plan.label}`,
    description: `Accès ${plan.label} — abonnement mensuel sans engagement.`,
    type: 'SERVICE',
    category: 'SOFTWARE',
  });

  const created = await paypalRequest('POST', '/v1/billing/plans', {
    product_id: product.id,
    name: `POUSSE. ENCORE. ${plan.label} — mensuel`,
    description: `Abonnement mensuel ${plan.label}, résiliable à tout moment.`,
    status: 'ACTIVE',
    billing_cycles: [
      {
        frequency: { interval_unit: 'MONTH', interval_count: 1 },
        tenure_type: 'REGULAR',
        sequence: 1,
        total_cycles: 0,
        pricing_scheme: {
          fixed_price: {
            value: (plan.amount / 100).toFixed(2),
            currency_code: 'EUR',
          },
        },
      },
    ],
    payment_preferences: {
      auto_bill_outstanding: true,
      payment_failure_threshold: 3,
    },
  });

  db.prepare(
    'INSERT OR REPLACE INTO paypal_plans (plan, plan_id, product_id, created_at) VALUES (?, ?, ?, ?)'
  ).run(planId, created.id, product.id, now());
  audit(null, 'paypal_plan_created', { plan: planId, planId: created.id });
  return created.id;
}

function planFromPaypalPlanId(planId) {
  if (!planId) return null;
  const row = db.prepare('SELECT plan FROM paypal_plans WHERE plan_id = ?').get(planId);
  return row?.plan || null;
}

/* ------------------------------------------------------------------ */
/*  Souscription                                                      */
/* ------------------------------------------------------------------ */

export async function createPaypalCheckout(user, planId) {
  if (!PLANS[planId] || planId === 'base') {
    throw Object.assign(new Error('Offre inconnue.'), { status: 400, code: 'invalid_plan' });
  }
  const paypalPlanId = await ensurePaypalPlan(planId);
  const subscription = await paypalRequest('POST', '/v1/billing/subscriptions', {
    plan_id: paypalPlanId,
    custom_id: user.id,
    subscriber: { email_address: user.email },
    application_context: {
      brand_name: 'POUSSE. ENCORE.',
      locale: 'fr-FR',
      shipping_preference: 'NO_SHIPPING',
      user_action: 'SUBSCRIBE_NOW',
      return_url: `${config.appUrl}/api/billing/paypal/return`,
      cancel_url: `${config.appUrl}/api/billing/paypal/cancel`,
    },
  });
  const approve = (subscription.links || []).find((l) => l.rel === 'approve');
  if (!approve?.href) {
    throw Object.assign(new Error('PayPal n’a pas fourni de lien d’approbation.'), {
      status: 502,
      code: 'paypal_no_approve_link',
    });
  }
  audit(user.id, 'paypal_subscription_created', { plan: planId, subscriptionId: subscription.id });
  return { url: approve.href, id: subscription.id };
}

function periodEndFromSubscription(sub) {
  const raw = sub?.billing_info?.next_billing_time || sub?.billing_info?.last_payment?.time || null;
  return raw ? new Date(raw).toISOString() : null;
}

function applyPaypalSubscription(userId, sub) {
  const plan = planFromPaypalPlanId(sub?.plan_id);
  const status = String(sub?.status || '').toUpperCase();
  const active = status === 'ACTIVE' || status === 'APPROVED';
  const periodEnd = periodEndFromSubscription(sub);
  db.prepare(
    `UPDATE users SET
       plan = COALESCE(?, plan),
       plan_status = ?,
       billing_provider = 'paypal',
       paypal_subscription_id = ?,
       current_period_end = COALESCE(?, current_period_end),
       cancel_at_period_end = ?,
       subscribed_at = COALESCE(subscribed_at, ?),
       updated_at = ?
     WHERE id = ?`
  ).run(
    plan,
    active ? 'active' : status === 'SUSPENDED' ? 'past_due' : status.toLowerCase() || 'active',
    sub?.id || null,
    periodEnd,
    status === 'CANCELLED' ? 1 : 0,
    sub?.start_time ? new Date(sub.start_time).toISOString() : now(),
    now(),
    userId
  );
}

/**
 * Retour depuis PayPal. On ne fait jamais confiance aux parametres d'URL :
 * l'abonnement est relu chez PayPal puis rattache au compte connecte.
 */
export async function confirmPaypalReturn(user, subscriptionId) {
  if (!subscriptionId) {
    throw Object.assign(new Error('Abonnement PayPal manquant.'), {
      status: 400,
      code: 'missing_subscription',
    });
  }
  const sub = await paypalRequest('GET', `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`);
  if (sub.custom_id !== user.id) {
    throw Object.assign(new Error('Cet abonnement PayPal appartient à un autre compte.'), {
      status: 403,
      code: 'paypal_owner_mismatch',
    });
  }
  const status = String(sub.status || '').toUpperCase();
  if (status !== 'ACTIVE' && status !== 'APPROVED') {
    return { activated: false, status: status.toLowerCase() || 'pending' };
  }
  applyPaypalSubscription(user.id, sub);
  const plan = planFromPaypalPlanId(sub.plan_id);
  audit(user.id, 'paypal_subscription_activated', { plan, subscriptionId: sub.id });
  if (plan === 'avance') {
    const amount = Math.round(Number(PLANS.avance.amount));
    await qualifyReferral(user.id, sub.id, amount);
  }
  return { activated: true, status: 'active', plan };
}

export async function cancelPaypalSubscription(user) {
  if (!user.paypal_subscription_id) {
    return { ok: true, cancelAtPeriodEnd: true };
  }
  try {
    await paypalRequest('POST', `/v1/billing/subscriptions/${encodeURIComponent(user.paypal_subscription_id)}/cancel`, {
      reason: 'Résiliation demandée par le client',
    });
  } catch (err) {
    /* Deja annule chez PayPal : on continue la mise a jour locale. */
    if (!/already|CANCEL/i.test(err.message)) console.error('[paypal] cancel', err.message);
  }
  db.prepare(
    `UPDATE users SET cancel_at_period_end = 1, plan_status = 'canceled', updated_at = ? WHERE id = ?`
  ).run(now(), user.id);
  audit(user.id, 'subscription_cancelled', { provider: 'paypal' });
  return { ok: true, cancelAtPeriodEnd: true };
}

export async function refundPaypal(user) {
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

  const saleId = user.paypal_last_sale_id;
  let refundId = null;
  if (saleId) {
    const refund = await paypalRequest(
      'POST',
      `/v1/payments/sale/${encodeURIComponent(saleId)}/refund`,
      {}
    );
    refundId = refund?.id || null;
  }
  if (user.paypal_subscription_id) {
    try {
      await paypalRequest(
        'POST',
        `/v1/billing/subscriptions/${encodeURIComponent(user.paypal_subscription_id)}/cancel`,
        { reason: 'Remboursement — rétractation 14 jours' }
      );
    } catch (err) {
      console.error('[paypal] cancel after refund', err.message);
    }
  }
  const ts = now();
  db.prepare(
    `UPDATE users SET
       refund_requested_at = COALESCE(refund_requested_at, ?),
       refunded_at = ?, plan_status = 'refunded', cancel_at_period_end = 1,
       current_period_end = ?, updated_at = ?
     WHERE id = ?`
  ).run(ts, ts, ts, ts, user.id);
  revokeReferralRewardForFilleul(user.id, 'remboursement du filleul');
  audit(user.id, 'refund_completed', { provider: 'paypal', refundId });
  return { ok: true, refundId, provider: 'paypal' };
}

/* ------------------------------------------------------------------ */
/*  Webhooks PayPal (verification aupres de l'API)                     */
/* ------------------------------------------------------------------ */

export async function handlePaypalWebhook(headers, rawBody) {
  if (!config.paypal.configured || !config.paypal.webhookId) {
    throw Object.assign(new Error('Webhook PayPal non configuré (PAYPAL_WEBHOOK_ID manquant).'), {
      status: 503,
      code: 'paypal_webhook_not_configured',
    });
  }
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Payload PayPal invalide.'), { status: 400, code: 'invalid_payload' });
  }
  if (!event?.id || !event?.event_type) {
    throw Object.assign(new Error('Événement PayPal incomplet.'), { status: 400, code: 'invalid_event' });
  }

  const verification = await paypalRequest('POST', '/v1/notifications/verify-webhook-signature', {
    auth_algo: headers['paypal-auth-algo'],
    cert_url: headers['paypal-cert-url'],
    transmission_id: headers['paypal-transmission-id'],
    transmission_sig: headers['paypal-transmission-sig'],
    transmission_time: headers['paypal-transmission-time'],
    webhook_id: config.paypal.webhookId,
    webhook_event: event,
  });
  if (verification?.verification_status !== 'SUCCESS') {
    throw Object.assign(new Error('Signature webhook PayPal invalide.'), {
      status: 400,
      code: 'invalid_signature',
    });
  }

  const seen = db.prepare('SELECT 1 FROM billing_events WHERE id = ?').get(event.id);
  if (seen) return { received: true, duplicate: true };
  db.prepare('INSERT INTO billing_events (id, type, created_at) VALUES (?, ?, ?)').run(
    event.id,
    `paypal.${event.event_type}`,
    now()
  );

  const resource = event.resource || {};
  const type = event.event_type;

  switch (type) {
    case 'BILLING.SUBSCRIPTION.ACTIVATED':
    case 'BILLING.SUBSCRIPTION.UPDATED': {
      const user = resource.custom_id ? getUserById(resource.custom_id) : null;
      if (!user) break;
      applyPaypalSubscription(user.id, resource);
      audit(user.id, 'subscription_updated', { provider: 'paypal', status: resource.status });
      break;
    }

    case 'BILLING.SUBSCRIPTION.SUSPENDED': {
      const user = resource.custom_id ? getUserById(resource.custom_id) : null;
      if (!user) break;
      db.prepare(`UPDATE users SET plan_status = 'past_due', updated_at = ? WHERE id = ?`).run(
        now(),
        user.id
      );
      audit(user.id, 'invoice_payment_failed', { provider: 'paypal' });
      break;
    }

    case 'BILLING.SUBSCRIPTION.CANCELLED':
    case 'BILLING.SUBSCRIPTION.EXPIRED': {
      const user = resource.custom_id
        ? getUserById(resource.custom_id)
        : db
            .prepare('SELECT * FROM users WHERE paypal_subscription_id = ?')
            .get(resource.id);
      if (!user) break;
      db.prepare(
        `UPDATE users SET plan_status = 'canceled', cancel_at_period_end = 1,
           current_period_end = COALESCE(?, current_period_end), updated_at = ? WHERE id = ?`
      ).run(periodEndFromSubscription(resource), now(), user.id);
      audit(user.id, 'subscription_deleted', { provider: 'paypal', subscriptionId: resource.id });
      break;
    }

    case 'PAYMENT.SALE.COMPLETED': {
      const subId = resource.billing_agreement_id || null;
      const user = resource.custom
        ? getUserById(resource.custom)
        : subId
          ? db.prepare('SELECT * FROM users WHERE paypal_subscription_id = ?').get(subId)
          : null;
      if (!user) break;
      const amount = Math.round(Number(resource.amount?.total || 0) * 100);
      db.prepare(
        `UPDATE users SET plan_status = 'active', billing_provider = 'paypal',
           paypal_last_sale_id = ?, last_invoice_id = ?, updated_at = ? WHERE id = ?`
      ).run(resource.id || null, resource.id || null, now(), user.id);
      audit(user.id, 'invoice_paid', { provider: 'paypal', saleId: resource.id, amount });
      await qualifyReferral(user.id, resource.id, amount);
      break;
    }

    case 'PAYMENT.SALE.REFUNDED': {
      const subId = resource.billing_agreement_id || null;
      const user = subId
        ? db.prepare('SELECT * FROM users WHERE paypal_subscription_id = ?').get(subId)
        : null;
      if (!user) break;
      db.prepare(
        `UPDATE users SET refunded_at = COALESCE(refunded_at, ?), plan_status = 'refunded',
           current_period_end = ?, updated_at = ? WHERE id = ?`
      ).run(now(), now(), now(), user.id);
      revokeReferralRewardForFilleul(user.id, 'paiement remboursé');
      break;
    }

    default:
      break;
  }

  return { received: true };
}

export function paypalStatus() {
  return {
    configured: config.paypal.configured,
    mode: config.paypal.mode,
    webhookConfigured: Boolean(config.paypal.webhookId),
  };
}
