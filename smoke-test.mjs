import http from 'node:http';

const BASE = process.env.BASE || 'http://127.0.0.1:3000';

let failures = 0;
function check(cond, label, extra) {
  if (cond) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${extra ? ' :: ' + JSON.stringify(extra) : ''}`);
  }
}

function makeClient() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async req(method, path, body, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.Cookie = cookie;
      if (opts.origin) headers.Origin = opts.origin;
      const res = await fetch(BASE + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      });
      const set = res.headers.getSetCookie?.() || [];
      for (const c of set) {
        const pair = c.split(';')[0];
        if (pair.startsWith('pe_session=')) cookie = pair;
      }
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, data };
    },
  };
}

const stamp = Date.now();
const A = makeClient();
const B = makeClient();

console.log('\n[1] Configuration publique');
{
  const r = await A.req('GET', '/api/config');
  check(r.status === 200 && r.data.plans.avance.amount === 999, 'catalogue serveur (9,99 €)', r.data);
  check(r.data.billing.sandboxEnabled === true, 'mode caisse d’essai actif');
  check(r.data.paypal && r.data.paypal.configured === false, 'PayPal signalé comme non configuré');
}

console.log('\n[2] Création de compte sécurisée');
const emailA = `alex.${stamp}@example.com`;
const emailB = `bea.${stamp}@example.com`;
let refA = '';
{
  const bad = await A.req('POST', '/api/auth/register', {
    email: emailA, password: 'court', name: 'Alex', acceptTerms: true,
  });
  check(bad.status === 400 && bad.data.error.code === 'weak_password', 'mot de passe faible refusé');
  const terms = await A.req('POST', '/api/auth/register', {
    email: emailA, password: 'Pompes!2026x', name: 'Alex',
  });
  check(terms.status === 400 && terms.data.error.code === 'terms_required', 'CGV obligatoires');
  const r = await A.req('POST', '/api/auth/register', {
    email: emailA, password: 'Pompes!2026x', name: 'Alex', acceptTerms: true,
  });
  check(r.status === 201 && r.data.state.user.plan === 'base', 'compte créé + session', r.data);
  check(Boolean(A.cookie), 'cookie de session HttpOnly émis');
  refA = r.data.state.referral.code;
  check(/^MAX-[A-Z0-9]{6}$/.test(refA), 'code parrain généré côté serveur', refA);
  check(r.data.state.user.subscription === null, 'aucun abonnement par défaut');
}

console.log('\n[3] Authentification');
{
  const noAuth = await makeClient().req('GET', '/api/state');
  check(noAuth.status === 401, 'état protégé sans session');
  const dupe = await makeClient().req('POST', '/api/auth/register', {
    email: emailA.toUpperCase(), password: 'Pompes!2026x', name: 'Alex', acceptTerms: true,
  });
  check(dupe.status === 409, 'email déjà utilisé (insensible à la casse)');
  const wrong = await makeClient().req('POST', '/api/auth/login', { email: emailA, password: 'mauvais-pass1' });
  check(wrong.status === 401, 'mauvais mot de passe refusé');
  const login = await makeClient().req('POST', '/api/auth/login', { email: emailA, password: 'Pompes!2026x' });
  check(login.status === 200 && login.data.state.user.mail === emailA, 'connexion email + mot de passe');
}

console.log('\n[4] Préférences et séances (autorité serveur)');
{
  const prefs = await A.req('PATCH', '/api/state', { mode365: 'enchaine', series365: 7, plan: 'max', day: 300 });
  check(prefs.status === 200 && prefs.data.mode365 === 'enchaine', 'préférence enregistrée');
  check(prefs.data.plan === 'base' && prefs.data.day === 1, 'plan et jour non modifiables par le client');

  const cheat = await A.req('POST', '/api/workouts', { challengeId: 'c365', reps: 300 });
  check(cheat.status === 400 && cheat.data.error.code === 'reps_mismatch', 'volume falsifié rejeté', cheat.data);

  const w1 = await A.req('POST', '/api/workouts', { challengeId: 'c365', reps: 1 });
  check(w1.status === 201 && w1.data.state.day === 2, 'jour 1 validé, jour 2 débloqué', w1.data);
  const w2 = await A.req('POST', '/api/workouts', { challengeId: 'c365', reps: 2 });
  check(w2.status === 409 && w2.data.error.code === 'already_done_today', 'un seul défi 365 par jour');

  const locked = await A.req('POST', '/api/workouts', { challengeId: 'adv', reps: 47 });
  check(locked.status === 403 && locked.data.error.code === 'plan_required', 'défi Avancé verrouillé en Base');

  const beginner = await A.req('POST', '/api/workouts', { challengeId: 'beginner', reps: 15 });
  check(beginner.status === 201 && beginner.data.state.sessions[0].reps === 15, 'défi Débutant validé');
  const beginnerBad = await A.req('POST', '/api/workouts', { challengeId: 'beginner', reps: 99 });
  check(beginnerBad.status === 400, 'volume Débutant invalide refusé');
}

console.log('\n[4b] Concurrence : un seul 365 par jour');
{
  const C = makeClient();
  const regC = await C.req('POST', '/api/auth/register', {
    email: `camille.${stamp}@example.com`, password: 'Pompes!2026z', name: 'Camille', acceptTerms: true,
  });
  check(regC.status === 201, 'compte test concurrence créé');
  const [r1, r2] = await Promise.all([
    C.req('POST', '/api/workouts', { challengeId: 'c365', reps: 1 }),
    C.req('POST', '/api/workouts', { challengeId: 'c365', reps: 1 }),
  ]);
  const codes = [r1.status, r2.status].sort();
  check(codes[0] === 201 && codes[1] === 409, 'une seule validation sur deux requêtes simultanées', codes);
  const ws = await C.req('GET', '/api/workouts');
  check(ws.data.workouts.length === 1, 'une seule séance enregistrée', ws.data.workouts.length);
}

console.log('\n[5] Anti-CSRF');
{
  const u = new URL(BASE);
  const result = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: '/api/state',
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength('{"mode365":"fragmente"}'),
        Origin: 'https://evil.example',
        Cookie: A.cookie,
      },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, data: body }));
    });
    req.on('error', reject);
    req.end('{"mode365":"fragmente"}');
  });
  check(result.status === 403 && result.data.includes('csrf_blocked'), 'origine étrangère bloquée', result);
}

console.log('\n[6] Abonnement Max (caisse d’essai)');
{
  const r = await A.req('POST', '/api/billing/checkout', { plan: 'max' });
  check(r.status === 200 && r.data.mode === 'sandbox' && r.data.url.includes('token='), 'session de paiement créée', r.data);
  const token = new URL(BASE + r.data.url).searchParams.get('token');
  const info = await A.req('GET', `/api/billing/sandbox?token=${encodeURIComponent(token)}`);
  check(info.status === 200 && info.data.amount === 1999, 'montant serveur 19,99 €', info.data);
  const done = await A.req('POST', '/api/billing/sandbox/complete', { token, acceptTerms: true });
  check(done.status === 200 && done.data.state.plan === 'max', 'offre Max activée', done.data);
  check(done.data.state.subscription.sandbox === true, 'abonnement marqué test');
  const replay = await A.req('POST', '/api/billing/sandbox/complete', { token, acceptTerms: true });
  check(replay.status === 409, 'lien de paiement à usage unique');
  const paypal = await A.req('POST', '/api/billing/checkout', { plan: 'max', provider: 'paypal' });
  check(
    paypal.status === 200 && paypal.data.mode === 'sandbox',
    'PayPal non configuré : repli sur la caisse d’essai',
    paypal.data
  );
  const adv = await A.req('POST', '/api/workouts', { challengeId: 'adv', reps: 47, variants: [{ index: 0, reps: 15 }, { index: 1, reps: 12 }, { index: 2, reps: 10 }, { index: 3, reps: 10 }] });
  check(adv.status === 201 && adv.data.state.progress.adv.done === true, 'circuit Avancé validé (Max)', adv.data);
}

console.log('\n[7] Parrainage serveur');
{
  const reg = await B.req('POST', '/api/auth/register', {
    email: emailB, password: 'Pompes!2026y', name: 'Bea', acceptTerms: true,
  });
  check(reg.status === 201, 'compte filleul créé');
  const self = await B.req('POST', '/api/referral/apply', { code: reg.data.state.referral.code });
  check(self.status === 400 && self.data.error.code === 'self_referral', 'auto-parrainage refusé');
  const apply = await B.req('POST', '/api/referral/apply', { code: refA });
  check(apply.status === 200 && apply.data.status === 'pending', 'code parrain appliqué', apply.data);
  const twice = await B.req('POST', '/api/referral/apply', { code: refA });
  check(twice.status === 409 && twice.data.error.code === 'referral_already_applied', 'un seul code par filleul');

  const before = await A.req('GET', '/api/referral');
  check(before.data.earned === false, 'récompense pas encore attribuée');

  const co = await B.req('POST', '/api/billing/checkout', { plan: 'avance' });
  const token = new URL(BASE + co.data.url).searchParams.get('token');
  const done = await B.req('POST', '/api/billing/sandbox/complete', { token, acceptTerms: true });
  check(done.status === 200 && done.data.state.plan === 'avance', 'filleul passé en Avancé', done.data);

  const after = await A.req('GET', '/api/referral');
  check(after.data.earned === true && after.data.conversions === 1, 'parrain Max crédité', after.data);
  check(after.data.referrals[0].status === 'rewarded', 'conversion enregistrée comme récompensée');
}

console.log('\n[8] Résiliation, remboursement, révocation');
{
  const res = await A.req('POST', '/api/billing/cancel', { cancel: true });
  check(res.status === 200 && res.data.state.subscription.status === 'cancelled', 'résiliation en fin de période');
  check(res.data.state.plan === 'max', 'accès conservé jusqu’à la fin de période');
  const resume = await A.req('POST', '/api/billing/cancel', { cancel: false });
  check(resume.data.state.subscription.status === 'active', 'réactivation possible');

  const refund = await B.req('POST', '/api/billing/refund', {});
  check(refund.status === 200 && refund.data.state.plan === 'base', 'rétractation 14 jours : accès coupé', refund.data);
  const revoked = await A.req('GET', '/api/referral');
  check(revoked.data.earned === false, 'récompense révoquée après remboursement', revoked.data);
  const refund2 = await B.req('POST', '/api/billing/refund', {});
  check(refund2.status === 409, 'double remboursement refusé');
}

console.log('\n[9] Suppression de compte (RGPD)');
{
  const bad = await B.req('DELETE', '/api/me', { password: 'faux' });
  check(bad.status === 403, 'mot de passe requis');
  const del = await B.req('DELETE', '/api/me', { password: 'Pompes!2026y' });
  check(del.status === 200, 'compte supprimé');
  const me = await B.req('GET', '/api/me');
  check(me.status === 401, 'session détruite');
  const login = await makeClient().req('POST', '/api/auth/login', { email: emailB, password: 'Pompes!2026y' });
  check(login.status === 401, 'identifiants supprimés');
}

console.log(`\n${failures === 0 ? 'TOUS LES TESTS PASSENT' : failures + ' TEST(S) EN ÉCHEC'}\n`);
process.exit(failures === 0 ? 0 : 1);
