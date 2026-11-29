import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { runner } from 'node-pg-migrate';
import { describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_ACCOUNT_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('URL-12 additive upgrade from the pre-existing schema', () => {
  it('preserves an existing link and its defaults when applying only the new migration', async () => {
    const url = new URL(databaseUrl!);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/account_auth_test')
      throw new Error('Dedicated loopback account_auth_test database required');
    const schema = `upgrade_fixture_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: databaseUrl, max: 1 });
    const options = {
      databaseUrl: { connectionString: databaseUrl, options: `-c search_path=${schema},public` },
      dir: 'migrations',
      direction: 'up' as const,
      noLock: true,
      schema,
      createSchema: true,
      migrationsSchema: schema,
      migrationsTable: 'pgmigrations',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 1,
      options: `-c search_path=${schema},public`,
    });
    try {
      await runner({ ...options, count: 5 });
      const user = randomUUID(),
        link = randomUUID();
      await pool.query('INSERT INTO users (id,email) VALUES ($1,$2)', [
        user,
        `${user}@example.invalid`,
      ]);
      await pool.query("INSERT INTO slug_reservations (slug) VALUES ('OldLink')");
      await pool.query(
        "INSERT INTO links (id,user_id,slug,destination_url,click_count) VALUES ($1,$2,'OldLink','https://example.invalid/',9)",
        [link, user],
      );
      await runner(options);
      const row = (
        await pool.query(
          'SELECT slug, destination_url, click_count::text, disabled_at, redirect_revision::text FROM links WHERE id=$1',
          [link],
        )
      ).rows[0];
      expect(row).toEqual({
        slug: 'OldLink',
        destination_url: 'https://example.invalid/',
        click_count: '9',
        disabled_at: null,
        redirect_revision: '0',
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  }, 30_000);
});
