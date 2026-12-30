import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { createPool, transaction } from '../src/db.js';
import { validateDatabaseUrl } from '../src/config.js';

export async function migrate(pool: Pool, appRole = process.env.APP_DB_ROLE ?? 'restaurant_app'): Promise<void> {
  if (!['restaurant_app', 'restaurant_test_app'].includes(appRole)) throw new Error('APP_DB_ROLE 不在本轮固定角色白名单');
  const directory = new URL(existsSync(new URL('../migrations', import.meta.url)) ? '../migrations/' : '../../migrations/', import.meta.url);
  const migrations = ['001_merchant_core', '002_assets', '003_asset_upload_intents', '004_websites', '005_menu_vision', '006_website_react', '007_website_usage', '008_reservations', '009_analytics', '010_ai_metering', '011_billing_catalog', '012_website_content', '013_calendar_test_credits', '014_calendar_credit_guards', '015_hosted_sites', '016_conversation_agent', '017_conversation_menu_sources', '018_conversation_menu_source_guard', '019_conversation_reply_preview', '020_reservation_owner_notifications', '021_reservation_internal_notes', '022_reservation_note_revision', '023_photo_candidates', '024_photo_guards', '025_photo_integrity', '026_website_languages', '027_illustrations', '028_website_display', '029_website_domains', '030_monthly_plans', '031_platform_admin', '032_platform_traffic', '033_paypal_sandbox'].map(version => {
    const sql = readFileSync(new URL(`${version}.sql`, directory), 'utf8');
    return { version, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
  await transaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('merchant-core-migrations'))");
    const role = await db.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolcanlogin FROM pg_roles WHERE rolname=$1`, [appRole]);
    if (!role.rows[0] || !role.rows[0].rolcanlogin || role.rows[0].rolsuper || role.rows[0].rolcreatedb || role.rows[0].rolcreaterole || role.rows[0].rolbypassrls) throw new Error('应用角色不存在或具有管理权限');
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const { version, sql, checksum } of migrations) {
      const applied = await db.query('SELECT checksum FROM schema_migrations WHERE version=$1', [version]);
      if (applied.rows[0]) {
        if (applied.rows[0].checksum !== checksum) throw new Error('已执行迁移被修改，必须创建新迁移');
        continue;
      }
      await db.query(sql);
      await db.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)', [version, checksum]);
    }
  });
}
async function main(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) throw new Error('缺少 MIGRATION_DATABASE_URL');
  validateDatabaseUrl(url);
  const pool = createPool(url);
  try { await migrate(pool); process.stdout.write('数据库迁移完成\n'); } finally { await pool.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => { process.stderr.write('迁移失败，请核查 owner 配置、角色及迁移校验\n'); process.exitCode = 1; });
