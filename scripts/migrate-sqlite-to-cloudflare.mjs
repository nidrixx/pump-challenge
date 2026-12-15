import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [databasePath, workerUrl] = process.argv.slice(2);
const token = process.env.CLOUDFLARE_MIGRATION_TOKEN;
if (!databasePath || !workerUrl || !token) {
  console.error('Usage: CLOUDFLARE_MIGRATION_TOKEN=... node scripts/migrate-sqlite-to-cloudflare.mjs <sqlite-file> <https-worker-url>');
  process.exit(2);
}
if (!existsSync(databasePath)) {
  console.error('SQLite file not found.');
  process.exit(2);
}

const target = new URL(workerUrl);
if (target.protocol !== 'https:') {
  console.error('The migration target must use HTTPS.');
  process.exit(2);
}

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
const database = new DatabaseSync(resolve(databasePath));
const exported = {};
try {
  for (const table of tables) {
    exported[table] = table === 'login_sessions'
      ? []
      : database.prepare(`SELECT * FROM ${table}`).all();
  }
} finally {
  database.close();
}

const response = await fetch(new URL('/api/admin/import-database', target), {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ tables: exported }),
});
const result = await response.json().catch(() => null);
if (!response.ok) {
  console.error(`Import failed (${response.status}): ${result?.error?.message || 'Unknown error.'}`);
  process.exit(1);
}

console.log('SQLite database imported successfully.');
for (const [table, count] of Object.entries(result.imported || {})) {
  console.log(`${table}: ${count}`);
}
