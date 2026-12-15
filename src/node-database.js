import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { initializeDatabase } from './db.js';

mkdirSync(dirname(config.dbFile), { recursive: true });

export const database = new DatabaseSync(config.dbFile);
initializeDatabase(database);
