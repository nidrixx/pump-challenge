import { db } from '../src/db.js';
import { config } from '../src/config.js';

const confirm = process.argv.includes('--yes');

if (!confirm) {
  console.log('');
  console.log('Cette commande supprime TOUTES les données :');
  console.log(`  ${config.dbFile}`);
  console.log('');
  console.log('Relance avec : npm run db:reset -- --yes');
  process.exit(1);
}

db.exec(`
  DELETE FROM sandbox_checkouts;
  DELETE FROM billing_events;
  DELETE FROM referrals;
  DELETE FROM challenge_progress;
  DELETE FROM workouts;
  DELETE FROM login_sessions;
  DELETE FROM oauth_accounts;
  DELETE FROM audit_log;
  DELETE FROM users;
`);
console.log('Base réinitialisée.');
