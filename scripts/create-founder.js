import { randomBytes } from 'node:crypto';
import { config } from '../src/config.js';
import { db, now } from '../src/db.js';
import { createUser, getUserByEmail } from '../src/auth.js';
import {
  normalizeEmail,
  isValidEmail,
  checkPasswordStrength,
  hashPassword,
} from '../src/security.js';

/**
 * Cree (ou promeut) un compte fondateur avec l'offre Max a vie.
 *
 *   npm run founder -- --email=moi@example.com
 *   npm run founder -- --email=moi@example.com --password="MonMotDePasse1"
 *   npm run founder -- --email=moi@example.com --name="Alex" --reset-password
 */

const args = {};
for (const raw of process.argv.slice(2)) {
  if (!raw.startsWith('--')) continue;
  const body = raw.slice(2);
  const index = body.indexOf('=');
  if (index === -1) args[body] = true;
  else args[body.slice(0, index)] = body.slice(index + 1);
}

const email = normalizeEmail(args.email || '');
if (!email) {
  console.error('');
  console.error('Usage : npm run founder -- --email=moi@example.com [--password=...] [--name=...]');
  console.error('');
  process.exit(1);
}
if (!isValidEmail(email)) {
  console.error('Adresse email invalide.');
  process.exit(1);
}

let password = args.password ? String(args.password) : '';
let generated = false;
if (!password) {
  do {
    password = randomBytes(15).toString('base64url');
  } while (checkPasswordStrength(password));
  generated = true;
} else {
  const weak = checkPasswordStrength(password);
  if (weak) {
    console.error(weak);
    process.exit(1);
  }
}

const name = String(args.name || 'Fondateur').slice(0, 60) || 'Fondateur';
const existing = getUserByEmail(email);

function promote(userId) {
  const ts = now();
  db.prepare(
    `UPDATE users SET
       role = 'founder',
       plan = 'max',
       plan_status = 'founder',
       billing_provider = 'founder',
       subscribed_at = COALESCE(subscribed_at, ?),
       current_period_end = NULL,
       cancel_at_period_end = 0,
       refunded_at = NULL,
       refund_requested_at = NULL,
       updated_at = ?
     WHERE id = ?`
  ).run(ts, ts, userId);
}

if (existing) {
  promote(existing.id);
  if (args['reset-password']) {
    db.prepare('UPDATE users SET password_hash = ?, password_set = 1, updated_at = ? WHERE id = ?').run(
      await hashPassword(password),
      now(),
      existing.id
    );
  } else {
    password = '';
  }
  console.log('');
  console.log(`Compte existant promu fondateur : ${email}`);
  console.log('Offre Max active a vie (aucun paiement).');
  if (password) {
    console.log(`Nouveau mot de passe : ${password}`);
  } else {
    console.log('Mot de passe inchange. Utilise --reset-password pour le remplacer.');
  }
  console.log('');
} else {
  const user = await createUser({ email, password, name, phone: null, ip: 'cli' });
  promote(user.id);
  console.log('');
  console.log('Compte fondateur cree.');
  console.log(`  Email    : ${email}`);
  console.log(`  Nom      : ${name}`);
  if (generated) {
    console.log(`  Mot de passe : ${password}`);
    console.log('  Note ce mot de passe : il ne sera plus affiche.');
  }
  console.log('  Offre    : Max a vie (aucun paiement).');
  console.log('');
  console.log(`Base de donnees : ${config.dbFile}`);
  console.log('Connexion : http://localhost:' + config.port);
  console.log('');
}
