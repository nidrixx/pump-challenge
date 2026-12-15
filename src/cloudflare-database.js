import { initializeDatabase } from './db.js';

class SqliteStorageAdapter {
  constructor(storage) {
    this.storage = storage;
  }

  exec(sql) {
    for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) {
      if (!statement.toUpperCase().startsWith('PRAGMA')) this.storage.sql.exec(statement);
    }
  }

  prepare(sql) {
    const execute = (...values) => this.storage.sql.exec(sql, ...values);
    return {
      all: (...values) => execute(...values).toArray(),
      get: (...values) => execute(...values).toArray()[0],
      run: (...values) => {
        const cursor = execute(...values);
        return { changes: cursor.rowsWritten, lastInsertRowid: cursor.lastRowId };
      },
    };
  }

  close() {}

  transactionSync(fn) {
    return this.storage.transactionSync(fn);
  }
}

export function initializeCloudflareDatabase(storage) {
  storage.sql.exec('PRAGMA foreign_keys = ON');
  initializeDatabase(new SqliteStorageAdapter(storage), { migrate: false });
}
