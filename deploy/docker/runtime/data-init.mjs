import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ADVISORY_LOCK_KEY = 7283910421;

export async function initializeDataDatabase({
  client,
  seedDir = resolve(import.meta.dirname, '../../../data-platform/seed'),
  seedChinook = process.env.DAA_SEED_CHINOOK !== 'false',
} = {}) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ADVISORY_LOCK_KEY]);
    const { rows } = await client.query(
      "SELECT to_regclass('catalog.datasets') AS catalog_ready, to_regclass('public.album') AS chinook_ready",
    );
    const catalogReady = Boolean(rows[0]?.catalog_ready);
    const chinookReady = Boolean(rows[0]?.chinook_ready);

    if (catalogReady) {
      await client.query('COMMIT');
      return { action: 'preserved' };
    }

    let seededChinook = false;
    if (!chinookReady && seedChinook) {
      const chinookSql = await readFile(join(seedDir, '001-chinook.sql'), 'utf8');
      await client.query(chinookSql.replace(/^\uFEFF/, ''));
      seededChinook = true;
    }

    const catalogSql = await readFile(join(seedDir, '002-catalog.sql'), 'utf8');
    await client.query(catalogSql);

    await client.query('COMMIT');
    return { action: seededChinook ? 'seeded-chinook' : 'initialized-catalog' };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function runCli() {
  const connectionString = process.env.DATA_DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATA_DATABASE_URL is required');
  }

  const require = createRequire(resolve(import.meta.dirname, '../../../data-platform/package.json'));
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 10000 });
  try {
    const client = await pool.connect();
    try {
      const result = await initializeDataDatabase({ client });
      if (result.action === 'preserved') {
        console.log('Data database already initialized; existing tables and data preserved.');
      } else if (result.action === 'seeded-chinook') {
        console.log('Data database initialized with Chinook sample tables and catalog.');
      } else {
        console.log('Data database catalog initialized without Chinook sample tables.');
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCli();
}
