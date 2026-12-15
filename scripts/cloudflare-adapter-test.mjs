import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

process.env.NODE_ENV = 'test';
process.env.MIGRATION_SECRET = 'test-migration-secret';
globalThis.WebSocketPair = class WebSocketPair {};

const database = new DatabaseSync(':memory:');
const sql = {
  exec(query, ...values) {
    const statementText = query.trim();
    if (/^PRAGMA\b/i.test(statementText)) {
      database.exec(statementText);
      return { toArray: () => [], rowsWritten: 0, lastRowId: 0 };
    }
    const statement = database.prepare(statementText);
    if (/^(SELECT|WITH|EXPLAIN)\b/i.test(statementText)) {
      return { toArray: () => statement.all(...values), rowsWritten: 0, lastRowId: 0 };
    }
    const result = statement.run(...values);
    return {
      toArray: () => [],
      rowsWritten: result.changes,
      lastRowId: result.lastInsertRowid,
    };
  },
};
const storage = {
  sql,
  transactionSync(fn) {
    database.exec('BEGIN');
    try {
      const result = fn();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },
};
const ctx = { storage, blockConcurrencyWhile: (fn) => fn() };
const { createCloudflareApi } = await import('../src/cloudflare-api.js');
const api = createCloudflareApi(ctx);
const origin = 'https://test.workers.dev';
const register = await api.fetch(new Request(`${origin}/api/auth/register`, {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json' },
  body: JSON.stringify({
    email: 'cloudflare-adapter@example.com',
    password: 'StrongPass12345',
    name: 'Cloudflare Test',
    acceptTerms: true,
  }),
}));

assert.equal(register.status, 201);
const cookie = register.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie?.startsWith('pe_session='));
assert.match(register.headers.get('set-cookie'), /SameSite=Lax;.*Secure/);

const me = await api.fetch(new Request(`${origin}/api/me`, {
  headers: { origin, cookie },
}));
assert.equal(me.status, 200);
const initialState = await me.json();
assert.ok(initialState.state.user);

const workout = await api.fetch(new Request(`${origin}/api/workouts`, {
  method: 'POST',
  headers: { origin, cookie, 'content-type': 'application/json' },
  body: JSON.stringify({ challengeId: 'c365', reps: 1 }),
}));
assert.equal(workout.status, 201);
assert.equal((await workout.json()).state.day, 2);

const backupTables = {};
for (const table of [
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
]) {
  backupTables[table] = database.prepare(`SELECT * FROM ${table}`).all();
}
const destination = new DatabaseSync(':memory:');
const destinationStorage = {
  ...storage,
  sql: {
    ...sql,
    exec(query, ...values) {
      const statementText = query.trim();
      if (/^PRAGMA\b/i.test(statementText)) {
        destination.exec(statementText);
        return { toArray: () => [], rowsWritten: 0, lastRowId: 0 };
      }
      const statement = destination.prepare(statementText);
      if (/^(SELECT|WITH|EXPLAIN)\b/i.test(statementText)) {
        return { toArray: () => statement.all(...values), rowsWritten: 0, lastRowId: 0 };
      }
      const result = statement.run(...values);
      return { toArray: () => [], rowsWritten: result.changes, lastRowId: result.lastInsertRowid };
    },
  },
  transactionSync(fn) {
    destination.exec('BEGIN');
    try {
      const result = fn();
      destination.exec('COMMIT');
      return result;
    } catch (error) {
      destination.exec('ROLLBACK');
      throw error;
    }
  },
};
const migratedApi = createCloudflareApi({
  storage: destinationStorage,
  blockConcurrencyWhile: (fn) => fn(),
});
const importResponse = await migratedApi.fetch(new Request(`${origin}/api/admin/import-database`, {
  method: 'POST',
  headers: {
    authorization: 'Bearer test-migration-secret',
    'content-type': 'application/json',
  },
  body: JSON.stringify({ tables: backupTables }),
}));
assert.equal(importResponse.status, 200);
const restored = await migratedApi.fetch(new Request(`${origin}/api/me`, {
  headers: { origin, cookie },
}));
assert.equal(restored.status, 200);
assert.equal((await restored.json()).state.day, 2);

console.log('Cloudflare adapter signup, session, workout, and database migration OK');
