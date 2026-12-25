import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { databaseDiagnostics } from '../src/database-diagnostics.js';

test('distinguishes a hidden existing table from a missing migration without exposing raw values', async () => {
  const pool = { async query(sql: string, values: unknown[]) {
    assert.match(sql, /to_regclass/);
    const names = values[0] as string[];
    assert.ok(names.includes('photo_candidates'));
    assert.ok(names.includes('website_domains'));
    return { rows: names.map(name => ({ name, expected_role: true, expected_database: true,
      public_in_path: false, visible: false, in_public: name !== 'photo_candidates',
      password: 'private-password', search_path: 'private-path' })) };
  } } as unknown as Pick<Pool, 'query'>;
  const output = await databaseDiagnostics(pool, true);
  assert.match(output, /public_in_search_path=no/);
  assert.match(output, /users: visible=no public_exists=yes/);
  assert.match(output, /photo_candidates: visible=no public_exists=no/);
  assert.doesNotMatch(output, /private-/);
});

test('failed diagnostics and unexpected results do not expose provider errors or prevent shutdown', async () => {
  const fail = { async query() { throw new Error('postgresql://private-password'); } } as unknown as Pick<Pool, 'query'>;
  assert.match(await databaseDiagnostics(fail), /无法读取表目录/);
  assert.doesNotMatch(await databaseDiagnostics(fail), /private-password/);
  const malformed = { async query() { return { rows: [{ name: 'users', visible: 'private-value' }] }; } } as unknown as Pick<Pool, 'query'>;
  const output = await databaseDiagnostics(malformed);
  assert.match(output, /users: visible=unknown public_exists=unknown/);
  assert.doesNotMatch(output, /private-value|website_domains/);
});
