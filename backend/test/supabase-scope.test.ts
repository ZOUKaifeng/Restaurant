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
  assert.equal(migrations.length, 25);
  assert.equal(migrations[15].version, '016_conversation_agent');
  assert.equal(migrations[16].version, '017_conversation_menu_sources');
  assert.equal(migrations[17].version, '018_conversation_menu_source_guard');
  assert.equal(migrations[18].version, '019_conversation_reply_preview');
  const tables = projectTables(migrations);
  assert.equal(tables.length, 43);
  assert.equal(new Set(tables).size, tables.length);
  assert.ok(tables.includes('ai_calendar_credit_grants'));
  assert.ok(!tables.includes('conversation_events_sequence_seq'));
  assert.equal(migrations[4].checksum, 'a6dbb19ec846fc95bfbea90b7d0d2ca4cb3684d06cf1738689eb8e762a84d57c');
  assert.equal(migrations[9].checksum, '73461c93420bf4cc1af48013b647c27a6ad226fdf396be9a283acac263ae895e');
  assert.equal(migrations[15].checksum, '472e22793bef2c923a4367e54da9d22a3b569e042dec967ebfc8cd57f5f1bc93');
  const runner = readFileSync(new URL('../scripts/migrate.ts', import.meta.url), 'utf8');
  assert.deepEqual([...runner.matchAll(/'(\d{3}_[a-z_]+)'/g)].map(match => match[1]), migrations.map(migration => migration.version));
});

test('018仅修正JSON提取优先级，保留017所有身份和来源守卫', () => {
  const migrations = loadMigrations();
  const original = migrations[16].sql.slice(migrations[16].sql.indexOf('CREATE OR REPLACE FUNCTION'));
  const corrected = migrations[17].sql.slice(migrations[17].sql.indexOf('CREATE OR REPLACE FUNCTION'));
  assert.equal(corrected, original.replace("to_jsonb(t.asset_ids) @> NEW.input->'asset_ids'", "to_jsonb(t.asset_ids) @> (NEW.input->'asset_ids')"));
  assert.doesNotMatch(corrected, /ALTER TABLE|UPDATE public\.|INSERT INTO|DELETE FROM|SECURITY DEFINER|GRANT /);
});

test('017仅接受经典三字段或显式对话四字段，未知键、JSON null及布尔来源没有宽松路径', () => {
  const migrations = loadMigrations(), sql = migrations[16].sql;
  const check = sql.split('CREATE OR REPLACE FUNCTION')[0]!;
  for (const required of [
    'ALTER TABLE public.menu_jobs DROP CONSTRAINT menu_jobs_input_check;',
    'ALTER TABLE public.menu_jobs ADD CONSTRAINT menu_jobs_input_check CHECK ((',
    "CASE WHEN jsonb_typeof(input)='object' THEN",
    "input ?& ARRAY['asset_ids','consent_to_ai_processing','expected_revision']",
    "input->'consent_to_ai_processing'='true'::jsonb", "jsonb_typeof(input->'asset_ids')='array'",
    "input-ARRAY['asset_ids','consent_to_ai_processing','expected_revision']='{}'::jsonb OR",
    "input ? 'conversation_source'",
    "input-ARRAY['asset_ids','consent_to_ai_processing','expected_revision','conversation_source']='{}'::jsonb",
    "CASE WHEN jsonb_typeof(input->'conversation_source')='object' THEN",
    "(input->'conversation_source') ?& ARRAY['turn_id','action_id']",
    "(input->'conversation_source')-ARRAY['turn_id','action_id']='{}'::jsonb",
    "jsonb_typeof(input->'conversation_source'->'turn_id')='string'",
    "jsonb_typeof(input->'conversation_source'->'action_id')='string'",
    "input->'conversation_source'->>'turn_id' ~ '^ctn_[A-Za-z0-9_-]{24}$'",
    "input->'conversation_source'->>'action_id' ~ '^cac_[A-Za-z0-9_-]{24}$'", ') IS TRUE);',
  ]) assert.ok(check.includes(required), required);
  assert.equal((check.match(/ELSE false END/g) ?? []).length, 2);
  assert.doesNotMatch(check, /jsonb_strip_nulls|\|\||@>|IS NULL|IS NOT FALSE/i);
  assert.ok(migrations[4].sql.includes("CHECK (input->'expected_revision'=to_jsonb(expected_revision))"));
  assert.deepEqual([...sql.matchAll(/DROP CONSTRAINT ([a-z_]+)/g)].map(match => match[1]), ['menu_jobs_input_check']);
});

test('017插入对话任务只认同店同用户真实授权、有效租约和pending action，冻结实际素材角色', () => {
  const sql = loadMigrations()[16].sql;
  const insert = sql.split("  IF TG_OP='INSERT' THEN")[1]!.split('  IF (NEW.id,')[0]!;
  for (const required of [
    "IF NEW.input ? 'conversation_source' THEN", "jsonb_typeof(conversation_source) IS DISTINCT FROM 'object'",
    "conversation_source-ARRAY['turn_id','action_id']<>'{}'::jsonb",
    "jsonb_typeof(conversation_source->'turn_id') IS DISTINCT FROM 'string'",
    "jsonb_typeof(conversation_source->'action_id') IS DISTINCT FROM 'string'",
    "(conversation_source->>'turn_id' ~ '^ctn_[A-Za-z0-9_-]{24}$') IS DISTINCT FROM true",
    "(conversation_source->>'action_id' ~ '^cac_[A-Za-z0-9_-]{24}$') IS DISTINCT FROM true",
    'FROM public.conversation_turns t', 'JOIN public.conversation_actions ca',
    "ca.id=conversation_source->>'action_id' AND ca.turn_id=t.id AND ca.restaurant_id=t.restaurant_id",
    "t.id=conversation_source->>'turn_id' AND t.restaurant_id=NEW.restaurant_id AND t.requesting_user_id=NEW.requesting_user_id",
    "t.image_consent=true AND t.status='running' AND t.lease_token IS NOT NULL AND t.lease_expires_at>clock_timestamp()",
    "ca.tool_name='recognize_menu' AND ca.status='pending' AND ca.result IS NULL",
    "ca.arguments=jsonb_build_object('asset_ids',NEW.input->'asset_ids')",
    "ca.arguments->'asset_ids'=NEW.input->'asset_ids' AND to_jsonb(t.asset_ids) @> NEW.input->'asset_ids'",
    'FOR SHARE OF t,ca;', "IF NOT FOUND THEN", "USING ERRCODE='23514'",
    "a.id=source->>'id' AND a.restaurant_id=NEW.restaurant_id",
    "a.kind IN ('menu_source','restaurant_photo','dish_photo','logo') AND a.status='ready'",
    "a.safety_status='approved' AND a.rights_confirmed_at IS NOT NULL AND a.origin='upload'",
    "a.mime_type IN ('image/jpeg','image/png') AND a.size_bytes<=10485760",
    "source=jsonb_build_object('id',a.id,'mime_type',a.mime_type,'checksum',a.checksum,'size_bytes',a.size_bytes,",
    "'storage_key',a.storage_key,'storage_backend',a.storage_backend,'source_kind',a.kind)",
    "jsonb_agg(source->'id' ORDER BY ordinal)", "ids IS DISTINCT FROM NEW.input->'asset_ids'", 'total_size>20971520',
    "count(DISTINCT source->>'id')", 'count_sources<>jsonb_array_length(NEW.sources)',
  ]) assert.ok(insert.includes(required), required);
  assert.doesNotMatch(insert, /public_assets_confirmed|source->>'source_kind'\s+IN|SECURITY DEFINER/i);
});

test('017保持经典快照、不可变输入、状态与删除守卫及权限，表和函数清单不增加', () => {
  const migrations = loadMigrations(), sql = migrations[16].sql;
  const oldGuard = migrations[4].sql.split('CREATE FUNCTION guard_menu_job()')[1]!.split('CREATE TRIGGER menu_job_guard')[0]!;
  const guard = sql.split('CREATE OR REPLACE FUNCTION public.guard_menu_job()')[1]!.split('REVOKE ALL')[0]!;
  const classic = guard.match(/    ELSE\n([\s\S]*?)\n    END IF;\n    IF count_sources/)![1]!;
  const oldClassic = oldGuard.slice(oldGuard.indexOf('    SELECT jsonb_agg'), oldGuard.indexOf('    IF count_sources'));
  assert.equal(classic.replace(/\s+/g, ' ').trim(), oldClassic.replace(/\s+/g, ' ').trim());
  assert.equal(guard.slice(guard.indexOf('  IF (NEW.id,')), oldGuard.slice(oldGuard.indexOf('  IF (NEW.id,')));
  assert.equal(guard.match(/  IF TG_OP='DELETE'.+/)![0], oldGuard.match(/  IF TG_OP='DELETE'.+/)![0]);
  assert.equal(guard.slice(guard.indexOf('    IF count_sources'), guard.indexOf('  IF (NEW.id,')),
    oldGuard.slice(oldGuard.indexOf('    IF count_sources'), oldGuard.indexOf('  IF (NEW.id,')));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.guard_menu_job() FROM PUBLIC;'));
  assert.doesNotMatch(sql, /^\s*(?:CREATE TABLE|CREATE TYPE|CREATE DOMAIN|GRANT|UPDATE|INSERT|DELETE|BEGIN;|COMMIT;)|\bADD COLUMN\b/gmi);
  assert.deepEqual([...sql.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION ([a-z_.]+)\(/gm)].map(match => match[1]), ['public.guard_menu_job']);
  const functions = (entries: typeof migrations) => [...new Set(entries.flatMap(({ sql: source }) =>
    [...source.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION (?:public\.)?([a-z_]+)\(/gm)].map(match => match[1])))].sort();
  assert.deepEqual(functions(migrations.slice(0, 17)), functions(migrations.slice(0, 16)));
  assert.deepEqual(projectTables(migrations.slice(0, 17)), projectTables(migrations.slice(0, 16)));
  const api = readFileSync(new URL('../src/menu.ts', import.meta.url), 'utf8');
  assert.ok(api.includes("const value = body(request, ['asset_ids', 'consent_to_ai_processing'], ['expected_revision']);"));
  assert.ok(api.includes("Object.keys(result).some(key => !required.includes(key) && !optional.includes(key))"));
  assert.ok(api.indexOf("const value = body(request, ['asset_ids'") < api.indexOf('const job = await locked'));
});

test('身份序列仅接受指定 owner 的唯一 bigint ALWAYS IDENTITY，业务表共43张', () => {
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
