import { pool } from './db.js';
import { migrations } from './migrations/index.js';

const MIGRATION_LOCK_NAMESPACE = 1968247144;
const MIGRATION_LOCK_ID = 1;

async function runMigrations() {
  let client;
  let lockAcquired = false;

  try {
    client = await pool.connect();
    await client.query('SELECT pg_advisory_lock($1, $2)', [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_ID]);
    lockAcquired = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const { rows } = await client.query('SELECT version FROM schema_migrations');
    const appliedVersions = new Set(rows.map(({ version }) => String(version)));

    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue;

      await client.query('BEGIN');
      try {
        await migration.up(client);
        await client.query(
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
          [migration.version, migration.name],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }

    }

  } finally {
    if (client && lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [MIGRATION_LOCK_NAMESPACE, MIGRATION_LOCK_ID])
        .catch(() => undefined);
    }
    client?.release();
    await pool.end();
  }
}

runMigrations().catch((error) => {
  console.error('Database migration failed:', error?.message || error);
  process.exitCode = 1;
});
