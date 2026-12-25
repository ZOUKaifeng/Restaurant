import type { Pool } from 'pg';

const tables = [
  'users', 'website_jobs', 'menu_jobs', 'ai_model_calls', 'analytics_events',
  'billing_plan_versions', 'billing_subscriptions', 'website_version_sources',
  'website_content_actions', 'conversation_turns', 'conversation_actions',
  'conversation_events', 'conversation_calls', 'photo_candidates',
] as const;

// Read-only, best-effort diagnostics. Only fixed names and booleans reach logs;
// never print connection strings, server messages, search_path text or row data.
export async function databaseDiagnostics(pool: Pick<Pool, 'query'>, domainsEnabled = false): Promise<string> {
  const names: string[] = [...tables, ...(domainsEnabled ? ['website_domains'] : [])];
  try {
    const { rows } = await pool.query(`SELECT name,
      current_user='restaurant_app' AS expected_role,
      current_database()='postgres' AS expected_database,
      'public'=ANY(current_schemas(false)) AS public_in_path,
      to_regclass(name) IS NOT NULL AS visible,
      to_regclass('public.' || name) IS NOT NULL AS in_public
      FROM unnest($1::text[]) AS name`, [names]);
    const flag = (value: unknown) => value === true ? 'yes' : value === false ? 'no' : 'unknown';
    const lines = [`数据库诊断 [DATABASE_DIAGNOSTICS] role_is_restaurant_app=${flag(rows[0]?.expected_role)} database_is_postgres=${flag(rows[0]?.expected_database)} public_in_search_path=${flag(rows[0]?.public_in_path)}`];
    for (const name of names) {
      const row = rows.find(row => row.name === name);
      lines.push(`数据库表 [DATABASE_TABLE] ${name}: visible=${flag(row?.visible)} public_exists=${flag(row?.in_public)}`);
    }
    return lines.join('\n') + '\n';
  } catch {
    return '数据库诊断 [DATABASE_DIAGNOSTICS] 无法读取表目录；原始启动错误仍有效\n';
  }
}
