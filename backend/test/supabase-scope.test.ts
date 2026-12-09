import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectionConfig, loadMigrations, projectTables, verifyProjectRelations, OWNER_ROLE, PROJECT_REF, SESSION_HOST } from '../scripts/verify-supabase.js';
import { verifyRecoverySequences } from './recovery-all.js';

test('Supabase empty initializer catalogue contains the exact current migrations, including calendar schema but no grants', () => {
  const migrations = loadMigrations();
  assert.equal(migrations.length, 16);
  assert.equal(migrations[15].version, '016_conversation_agent');
  const tables = projectTables(migrations);
  assert.equal(tables.length, 42);
  assert.equal(new Set(tables).size, tables.length);
  assert.ok(tables.includes('ai_calendar_credit_grants'));
  assert.ok(!tables.includes('conversation_events_sequence_seq'));
  assert.equal(migrations[9].checksum, '73461c93420bf4cc1af48013b647c27a6ad226fdf396be9a283acac263ae895e');
});
test('身份序列仅接受指定 owner 的唯一 bigint ALWAYS IDENTITY，业务表仍为42张', () => {
  const expected = projectTables(loadMigrations());
  const tables = expected.map((name, oid) => ({ oid, name, owner: OWNER_ROLE, kind: 'r', force_rls: false, identity_sequence: false }));
  const sequence = { oid: 100, name: 'conversation_events_sequence_seq', owner: OWNER_ROLE, kind: 'S', force_rls: false, identity_sequence: true };
  assert.doesNotThrow(() => verifyProjectRelations([...tables, sequence].reverse(), expected));
  for (const sequences of [[], [sequence, sequence], [sequence, { ...sequence, name: 'unexpected_seq' }],
    [{ ...sequence, name: 'unexpected_seq' }], [{ ...sequence, owner: 'postgres' }],
    [{ ...sequence, identity_sequence: false }], [{ ...sequence, kind: 'r' }], [{ ...sequence, force_rls: true }]]) {
    assert.throws(() => verifyProjectRelations([...tables, ...sequences], expected), /安全检查阻断/);
  }
  assert.throws(() => verifyProjectRelations([...tables.slice(1), sequence], expected), /安全检查阻断/);
  assert.throws(() => verifyProjectRelations([...tables, sequence, { ...tables[0], name: 'unexpected_table' }], expected), /安全检查阻断/);
  assert.throws(() => verifyProjectRelations([{ ...tables[0], owner: 'postgres' }, ...tables.slice(1), sequence], expected), /安全检查阻断/);
});

test('恢复序列仅接受已归属的精确身份序列及bigint类型，不放行任意序列', () => {
  const relation = { name: 'public.conversation_events_sequence_seq', kind: 'S', owner: 'restaurant_test_owner' };
  const sequence = { name: relation.name, type: 'bigint', identity_sequence: true };
  assert.doesNotThrow(() => verifyRecoverySequences([relation], [sequence]));
  for (const relations of [[], [relation, relation], [{ ...relation, name: 'public.unexpected_seq' }],
    [{ ...relation, owner: 'postgres' }], [{ ...relation, kind: 'r' }]]) {
    assert.throws(() => verifyRecoverySequences(relations, [sequence]), /恢复验证未通过/);
  }
  for (const sequences of [[], [sequence, sequence], [{ ...sequence, name: 'public.unexpected_seq' }],
    [{ ...sequence, type: 'integer' }], [{ ...sequence, identity_sequence: false }]]) {
    assert.throws(() => verifyRecoverySequences([relation], sequences), /恢复验证未通过/);
  }
});

test('序列权限与恢复路径保持封闭，序列不参与业务行计数', () => {
  const verifier = readFileSync(new URL('../scripts/verify-supabase.ts', import.meta.url), 'utf8');
  const recovery = readFileSync(new URL('./recovery-all.ts', import.meta.url), 'utf8');
  for (const source of [verifier, recovery]) {
    assert.ok(source.includes("d.deptype='i'"));
    assert.ok(source.includes("a.attidentity='a'"));
    assert.ok(source.includes("t.relowner=c.relowner"));
    assert.ok(source.includes("a.atttypid='pg_catalog.int8'::regtype"));
  }
  assert.ok(verifier.includes("s.seqtypid='pg_catalog.int8'::regtype"));
  assert.ok(verifier.includes('for (const name of expectedTables)'));
  assert.ok(verifier.includes('return { tables: expectedTables.length, businessRows: 0 }'));
  assert.ok(verifier.includes("pg_catalog.has_sequence_privilege(r.role,o.oid,'USAGE,SELECT,UPDATE')"));
  assert.ok(verifier.includes("requireCheck(result.rowCount === 0, 'UNSAFE_OWNER_DEFAULT_ACL')"));
  assert.doesNotMatch(verifier, /GRANT\s+[^;]*ON\s+SEQUENCE/i);
  assert.ok(recovery.includes('for (const table of TABLES)'));
  assert.ok(recovery.includes('a.attidentity::text AS identity'));
  assert.ok(recovery.includes('pg_catalog.pg_sequence s ON s.seqrelid=c.oid'));
  assert.ok(recovery.includes('lines.filter(line => !schemaLines.includes(line))'));
  assert.ok(recovery.includes("'-w', '-Fc', '--schema=public', '--strict-names'"));
  assert.ok(recovery.includes('JSON.stringify(actualCatalog[key]) !== JSON.stringify(expectedCatalog[key])'));
});

test('Supabase initializer rejects other projects, hosts, ports, database names, roles and TLS overrides', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'table-folk-supabase-scope-'));
  const caFile = join(directory, 'test.crt');
  const previous = process.env.SUPABASE_PROJECT_REF;
  process.env.SUPABASE_PROJECT_REF = PROJECT_REF;
  try {
    await writeFile(caFile, '-----BEGIN CERTIFICATE-----\nsynthetic-not-a-real-certificate\n-----END CERTIFICATE-----\n');
    const base = `postgresql://restaurant_app.${PROJECT_REF}:synthetic@${SESSION_HOST}:5432/postgres?sslmode=verify-full`;
    const config = connectionConfig(base, 'restaurant_app', caFile);
    assert.equal(typeof config.ssl, 'object');
    assert.equal((config.ssl as { rejectUnauthorized: boolean }).rejectUnauthorized, true);
    for (const changed of [base.replace(PROJECT_REF, 'otherproject'), base.replace(SESSION_HOST, '127.0.0.1'), base.replace(':5432', ':6543'), base.replace('/postgres?', '/restaurant_dev?'), base.replace('restaurant_app.', 'postgres.'), base.replace('verify-full', 'require'), `${base}&host=other`, `${base}#override`]) {
      assert.throws(() => connectionConfig(changed, 'restaurant_app', caFile));
    }
    process.env.SUPABASE_PROJECT_REF = 'another';
    assert.throws(() => connectionConfig(base, 'restaurant_app', caFile), /安全检查阻断/);
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_PROJECT_REF; else process.env.SUPABASE_PROJECT_REF = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
