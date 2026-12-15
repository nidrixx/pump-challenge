import { db, now, newId, audit } from './db.js';
import { effectivePlan, planRank, publicUser, subscriptionView, getUserById } from './auth.js';

/* Catalogue faisant autorite cote serveur : le client ne peut pas inventer
   un defi, un volume ou un deblocage de variante. */
export const CHALLENGES = {
  c365: { id: 'c365', name: '365 Jours', kind: '365', tier: 'base' },
  beginner: { id: 'beginner', name: 'Débutant', kind: 'beginner', tier: 'base', total: 15 },
  adv: {
    id: 'adv', name: 'Niveau Avancé', kind: 'circuit', tier: 'avance',
    variants: [
      { n: 'Pompes normales', r: 15 },
      { n: 'Pompes écartées', r: 12 },
      { n: 'Pompes diamant', r: 10 },
      { n: 'Pompes pieds surélevés', r: 10 },
    ],
  },
  confirm: {
    id: 'confirm', name: 'Niveau Confirmé', kind: 'circuit', tier: 'avance',
    variants: [
      { n: 'Pompes écartées', r: 20 },
      { n: 'Pompes archer', r: 8 },
      { n: 'Pompes sphinx', r: 12 },
      { n: 'Pompes déclinées', r: 12 },
      { n: 'Pompes claquées', r: 8 },
    ],
  },
  pro1: {
    id: 'pro1', name: 'Pro 1 · Force Pure', kind: 'circuit', tier: 'max',
    variants: [
      { n: 'Pompes normales', r: 25 },
      { n: 'Pompes diamant', r: 15 },
      { n: 'Pompes archer', r: 10, unlockAt: 2 },
      { n: 'Pompes lestées', r: 8, unlockAt: 4 },
    ],
  },
  pro2: {
    id: 'pro2', name: 'Pro 2 · Explosivité', kind: 'circuit', tier: 'max',
    variants: [
      { n: 'Pompes sautées', r: 12 },
      { n: 'Pompes claquées', r: 10 },
      { n: 'Pompes sautées mains levées', r: 8, unlockAt: 2 },
      { n: 'Pompes écartées explosives', r: 12, unlockAt: 4 },
    ],
  },
  pro3: {
    id: 'pro3', name: 'Pro 3 · Endurance', kind: 'circuit', tier: 'max',
    variants: [
      { n: 'Pompes normales', r: 30 },
      { n: 'Pompes écartées', r: 20 },
      { n: 'Pompes sphinx', r: 15 },
      { n: 'Pompes déclinées', r: 15, unlockAt: 2 },
      { n: 'Pompes diamant', r: 12, unlockAt: 4 },
      { n: 'Pompes archer', r: 8, unlockAt: 6 },
    ],
  },
};

export const TIERS = { base: 0, avance: 1, max: 2 };

export function hasAccess(user, tier) {
  return planRank(effectivePlan(user)) >= (TIERS[tier] ?? 0);
}

export function getProgress(userId, challengeId) {
  const row = db
    .prepare('SELECT sets, done FROM challenge_progress WHERE user_id = ? AND challenge_id = ?')
    .get(userId, challengeId);
  return { sets: row?.sets ?? 0, done: Boolean(row?.done) };
}

export function referralStats(user) {
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status IN ('qualified','rewarded') THEN 1 ELSE 0 END) AS conversions,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'rewarded' THEN 1 ELSE 0 END) AS rewarded
       FROM referrals WHERE sponsor_id = ?`
    )
    .get(user.id) || {};
  const asFilleul = db
    .prepare('SELECT status, code FROM referrals WHERE filleul_id = ?')
    .get(user.id);
  return {
    code: user.ref_code,
    conversions: Number(row.conversions || 0),
    pending: Number(row.pending || 0),
    earned: Boolean(user.ref_rewarded_at),
    rewardedCount: Number(row.rewarded || 0),
    used: Boolean(user.ref_used),
    sponsorApplied: asFilleul ? asFilleul.code : null,
    sponsorStatus: asFilleul ? asFilleul.status : null,
  };
}

export function stateView(user) {
  const plan = effectivePlan(user);
  const progressRows = db
    .prepare('SELECT challenge_id, sets, done FROM challenge_progress WHERE user_id = ?')
    .all(user.id);
  const progress = {};
  for (const row of progressRows) {
    progress[row.challenge_id] = { sets: row.sets, done: Boolean(row.done) };
  }
  const sessions = db
    .prepare(
      `SELECT challenge_id, reps, detail, created_at FROM workouts
       WHERE user_id = ? ORDER BY created_at DESC LIMIT 60`
    )
    .all(user.id)
    .map((w) => ({
      date: w.created_at,
      id: w.challenge_id,
      name: CHALLENGES[w.challenge_id]?.name || w.challenge_id,
      reps: w.reps,
      detail: w.detail,
    }));

  let dayDone = [];
  try {
    dayDone = JSON.parse(user.day_done || '[]');
  } catch {
    dayDone = [];
  }

  let consent = null;
  try {
    consent = user.consent ? JSON.parse(user.consent) : null;
  } catch {
    consent = null;
  }

  return {
    user: publicUser(user),
    plan,
    day: user.day,
    dayDone,
    mode365: user.mode365,
    series365: user.series365,
    beginnerType: user.beginner_type,
    filter: user.filter,
    tipIndex: user.tip_index,
    obDone: Boolean(user.ob_done),
    progress,
    sessions,
    consent,
    subscription: subscriptionView(user),
    referral: referralStats(user),
    features: {
      coach: planRank(plan) >= 1,
      pro: planRank(plan) >= 2,
      max: planRank(plan) >= 2,
    },
    serverTime: now(),
  };
}

const PREF_FIELDS = {
  mode365: (v) => (v === 'fragmente' || v === 'enchaine' ? v : null),
  series365: (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 10 ? n : null;
  },
  beginnerType: (v) => (['diamant', 'claquées', 'sautées'].includes(v) ? v : null),
  filter: (v) => (['all', 'base', 'avance', 'max'].includes(v) ? v : null),
  tipIndex: (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : null;
  },
  obDone: (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : null),
};

export function updatePreferences(user, body) {
  const sets = [];
  const values = [];
  for (const [key, validate] of Object.entries(PREF_FIELDS)) {
    if (!(key in body)) continue;
    const value = validate(body[key]);
    if (value === null) continue;
    const column = {
      mode365: 'mode365',
      series365: 'series365',
      beginnerType: 'beginner_type',
      filter: 'filter',
      tipIndex: 'tip_index',
      obDone: 'ob_done',
    }[key];
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (!sets.length) return false;
  sets.push('updated_at = ?');
  values.push(now(), user.id);
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return true;
}

export function saveConsent(user, body) {
  const consent = {
    necessary: true,
    analytics: Boolean(body.analytics),
    personalization: Boolean(body.personalization),
    marketing: Boolean(body.marketing),
    date: now(),
    version: 1,
  };
  db.prepare('UPDATE users SET consent = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(consent),
    now(),
    user.id
  );
  audit(user.id, 'consent_updated', consent);
  return consent;
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Enregistre une seance validee. Le serveur recalcule l'objectif et refuse
 * toute valeur incoherente avec les regles du defi.
 */
export function recordWorkout(userInput, body) {
  /* Relecture juste avant l'ecriture : deux requetes simultanees ne peuvent pas
     toutes deux valider le defi 365 du jour. */
  const user = getUserById(userInput.id) || userInput;
  const challenge = CHALLENGES[body?.challengeId];
  if (!challenge) throw Object.assign(new Error('Défi inconnu.'), { status: 404, code: 'unknown_challenge' });

  if (!hasAccess(user, challenge.tier)) {
    throw Object.assign(new Error("Ton offre ne donne pas accès à ce défi."), {
      status: 403,
      code: 'plan_required',
      details: { requiredPlan: challenge.tier },
    });
  }

  const ts = now();
  let reps = 0;
  let detail = '';
  let newDay = user.day;

  if (challenge.kind === '365') {
    if (user.last_365_date === todayKey()) {
      throw Object.assign(new Error('Le défi 365 du jour est déjà validé. Reviens demain.'), {
        status: 409,
        code: 'already_done_today',
      });
    }
    reps = Math.min(365, Math.max(1, user.day));
    if (Number(body.reps) !== reps) {
      throw Object.assign(new Error(`Volume inattendu : ${reps} pompes attendues pour le jour ${user.day}.`), {
        status: 400,
        code: 'reps_mismatch',
        details: { expected: reps },
      });
    }
    const series = Math.min(user.series365, Math.max(1, reps));
    detail = user.mode365 === 'fragmente' ? `${series} série${series > 1 ? 's' : ''}` : 'enchaîné';
    newDay = Math.min(365, user.day + 1);
  } else if (challenge.kind === 'beginner') {
    reps = challenge.total;
    if (Number(body.reps) !== reps) {
      throw Object.assign(new Error('Le défi Débutant représente exactement 15 pompes (5 + 5 + 5).'), {
        status: 400,
        code: 'reps_mismatch',
        details: { expected: reps },
      });
    }
    detail = `5 + 5 + 5 · ${user.beginner_type}`;
  } else {
    const progress = getProgress(user.id, challenge.id);
    const unlocked = challenge.variants
      .map((v, index) => ({ ...v, index }))
      .filter((v) => !v.unlockAt || progress.sets >= v.unlockAt);

    const submitted = Array.isArray(body.variants) ? body.variants : [];
    if (submitted.length !== unlocked.length) {
      throw Object.assign(
        new Error(`Toutes les variantes débloquées doivent être réalisées (${unlocked.length} attendues).`),
        { status: 400, code: 'incomplete_circuit', details: { expected: unlocked.length } }
      );
    }
    let total = 0;
    for (let i = 0; i < unlocked.length; i += 1) {
      const v = unlocked[i];
      const item = submitted[i];
      const count = Number(item?.reps);
      const max = v.r * 2;
      if (!Number.isInteger(count) || count < 1 || count > max) {
        throw Object.assign(new Error(`Volume invalide pour « ${v.n} » (1 à ${max}).`), {
          status: 400,
          code: 'invalid_variant_reps',
          details: { variant: v.n, max },
        });
      }
      if (Number(item.index) !== v.index) {
        throw Object.assign(new Error('Ordre des variantes invalide.'), {
          status: 400,
          code: 'invalid_variant_order',
        });
      }
      total += count;
    }
    if (Number(body.reps) !== total) {
      throw Object.assign(new Error('Total de répétitions incohérent.'), {
        status: 400,
        code: 'reps_mismatch',
        details: { expected: total },
      });
    }
    reps = total;
    db.prepare(
      `INSERT INTO challenge_progress (user_id, challenge_id, sets, done, updated_at)
       VALUES (?, ?, 1, 1, ?)
       ON CONFLICT(user_id, challenge_id)
       DO UPDATE SET sets = sets + 1, done = 1, updated_at = excluded.updated_at`
    ).run(user.id, challenge.id, ts);
    const sets = getProgress(user.id, challenge.id).sets;
    detail = `circuit ${sets}${sets > 1 ? ' (rejeu)' : ''}`;
  }

  const workoutId = newId('wkt');
  db.prepare(
    `INSERT INTO workouts (id, user_id, challenge_id, reps, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(workoutId, user.id, challenge.id, reps, detail, ts);

  if (challenge.kind === '365') {
    let dayDone = [];
    try {
      dayDone = JSON.parse(user.day_done || '[]');
    } catch {
      dayDone = [];
    }
    dayDone.push(user.day);
    db.prepare(
      `UPDATE users SET day = ?, day_done = ?, last_365_date = ?, updated_at = ? WHERE id = ?`
    ).run(newDay, JSON.stringify(dayDone.slice(-400)), todayKey(), ts, user.id);
  } else {
    db.prepare('UPDATE users SET updated_at = ? WHERE id = ?').run(ts, user.id);
  }

  audit(user.id, 'workout_validated', {
    challengeId: challenge.id,
    reps,
    detail,
  });

  return { workoutId, reps, detail, day: newDay, challenge: challenge.id };
}

export function applySponsorCode(user, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^MAX-[A-Z0-9]{6}$/.test(code)) {
    throw Object.assign(new Error('Format de code invalide. Exemple : MAX-7K2Q9X.'), {
      status: 400,
      code: 'invalid_code',
    });
  }
  if (code === user.ref_code) {
    throw Object.assign(new Error('Tu ne peux pas utiliser ton propre code.'), {
      status: 400,
      code: 'self_referral',
    });
  }
  if (!['base', 'none'].includes(effectivePlan(user))) {
    throw Object.assign(new Error('Le code parrain doit être appliqué avant de souscrire un abonnement payant.'), {
      status: 409,
      code: 'already_subscribed',
    });
  }
  const existing = db.prepare('SELECT * FROM referrals WHERE filleul_id = ?').get(user.id);
  if (existing) {
    throw Object.assign(new Error('Un code parrain a déjà été appliqué à ce compte.'), {
      status: 409,
      code: 'referral_already_applied',
    });
  }
  const sponsor = db.prepare('SELECT * FROM users WHERE ref_code = ?').get(code);
  if (!sponsor) {
    throw Object.assign(new Error('Ce code parrain est inconnu.'), { status: 404, code: 'unknown_sponsor' });
  }
  if (sponsor.id === user.id) {
    throw Object.assign(new Error('Tu ne peux pas utiliser ton propre code.'), {
      status: 400,
      code: 'self_referral',
    });
  }

  const ts = now();
  db.prepare('UPDATE users SET sponsor_id = ?, updated_at = ? WHERE id = ?').run(sponsor.id, ts, user.id);
  db.prepare(
    `INSERT INTO referrals (id, sponsor_id, filleul_id, code, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`
  ).run(newId('ref'), sponsor.id, user.id, code, ts);
  audit(user.id, 'sponsor_code_applied', { sponsorId: sponsor.id, code });

  return {
    code,
    sponsorName: sponsor.name,
    sponsorPlan: effectivePlan(sponsor),
    status: 'pending',
  };
}

export function deleteAccount(user, ip) {
  audit(user.id, 'account_deleted', { email: user.email }, ip);
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
}

export function getUser(userId) {
  return getUserById(userId);
}
