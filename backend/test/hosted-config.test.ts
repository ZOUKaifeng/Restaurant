import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadConfig, loadSitesConfig, websiteDeploymentMode, websitePublicOrigin, type Config } from '../src/config.js';
import { localWebsiteOrigin, publicationView, readPublicWebsite, WEBSITE_PUBLIC_READ_QUERY, type PublicWebsite } from '../src/website-access.js';
import type { Database } from '../src/db.js';
import { loadMigrations, projectTables } from '../scripts/verify-supabase.js';

const env: NodeJS.ProcessEnv = {
  NODE_ENV: 'test', DATABASE_URL: 'postgresql://restaurant_test_app:synthetic@127.0.0.1:55440/restaurant_test',
  APP_ORIGIN: 'https://app.example.test', TOKEN_PEPPER: 'synthetic-test-only-pepper-'.repeat(3),
  CURSOR_SECRET: 'synthetic-test-only-cursor-'.repeat(3), OUTBOX_ENCRYPTION_KEY: '0'.repeat(64),
};
const production: NodeJS.ProcessEnv = {
  ...env, NODE_ENV: 'production', EMAIL_MODE: 'postmark', POSTMARK_SERVER_TOKEN: 'synthetic-test-only-token',
  SMTP_FROM: 'noreply@example.test', STORAGE_MODE: 's3', S3_REGION: 'auto', S3_BUCKET: 'synthetic-assets',
};
const hosted = { SITE_HOSTED_ENABLED: 'true', SITE_PUBLIC_ORIGIN: 'https://sites.example.test' };

function replaceWebsite(config: Config, values: Partial<NonNullable<Config['website']>>): Config {
  return { ...config, website: { ...config.website!, ...values } };
}

test('支付开关仅后端解析，生产环境缺少 PayPal 配置时仍能提供预览', () => {
  assert.deepEqual(loadConfig(production).payments, { enabled: false, status: 'disabled' });
  const requested = { ...production, PAYPAL_ENABLED: 'true' };
  assert.deepEqual(loadConfig(requested).payments, { enabled: false, status: 'missing_configuration' });
  const configured = { ...requested, PAYPAL_ENVIRONMENT: 'live', PAYPAL_CLIENT_ID: 'test-id',
    PAYPAL_CLIENT_SECRET: 'test-secret', PAYPAL_WEBHOOK_ID: 'test-webhook' };
  assert.deepEqual(loadConfig(configured).payments, { enabled: false, status: 'pending_integration' });
  assert.equal(loadSitesConfig({ ...configured, ...hosted }).payments, undefined);
});

test('独立Sites入口不索取邮件或AI供应商密钥，生产Backend禁用邮件和S3规则不改变', () => {
  const withoutProviders = { ...env, NODE_ENV: 'production', ...hosted, STORAGE_MODE: 's3',
    S3_REGION: 'us-east-1', S3_BUCKET: 'synthetic-assets', DEEPSEEK_API_KEY: 'must-not-pass-to-sites' };
  const sites = loadSitesConfig(withoutProviders);
  assert.equal(sites.emailMode, 'disabled');
  assert.equal(sites.smtp, undefined);
  assert.equal(sites.postmark, undefined);
  assert.equal(sites.website?.apiKey, undefined);
  assert.equal(websiteDeploymentMode(sites), 'hosted');
  assert.throws(() => loadConfig({ ...withoutProviders, EMAIL_MODE: 'disabled' }), /EMAIL_MODE/);
  assert.throws(() => loadSitesConfig({ ...withoutProviders, STORAGE_MODE: 'local' }), /S3/);
});

test('托管Sites的Railway PORT必须等于SITE_PORT，否则流量与健康检查到不了监听端口', () => {
  const sitesEnv = { ...env, NODE_ENV: 'production', ...hosted, STORAGE_MODE: 's3',
    S3_REGION: 'us-east-1', S3_BUCKET: 'synthetic-assets', SITE_PORT: '4174' };
  assert.equal(loadSitesConfig({ ...sitesEnv, PORT: '4174' }).website?.port, 4174);
  assert.equal(loadSitesConfig(sitesEnv).website?.port, 4174);
  assert.throws(() => loadSitesConfig({ ...sitesEnv, PORT: '4000' }), /PORT 与 SITE_PORT/);
  // Backend legitimately listens on PORT=4000 with a separate SITE_PORT; it is not gated.
  const backend = loadConfig({ ...production, ...hosted, PORT: '4000', SITE_PORT: '4174' });
  assert.equal(backend.port, 4000);
  assert.equal(backend.website?.port, 4174);
});

test('开发和测试默认本地，站点监听和API端口互不覆盖', () => {
  for (const NODE_ENV of ['development', 'test']) {
    const config = loadConfig({ ...env, NODE_ENV, PORT: '4999' });
    assert.equal(config.website?.hosted, false);
    assert.equal(config.website?.host, '127.0.0.1');
    assert.equal(config.website?.port, 4174);
    assert.equal(config.port, 4999);
    assert.equal(websiteDeploymentMode(config), 'local');
    assert.equal(websitePublicOrigin(config), 'http://localhost:4174');
    const local = loadConfig({ ...env, NODE_ENV, SITE_HOSTED_ENABLED: 'false', SITE_PUBLIC_ORIGIN: 'http://127.0.0.1:4010', SITE_PORT: '4010' });
    assert.equal(websitePublicOrigin(local), 'http://127.0.0.1:4010');
  }
});

test('生产关闭托管无需站点origin，显式HTTPS不隐式启用，AI可缺省', () => {
  for (const SITE_HOSTED_ENABLED of [undefined, 'false']) {
    for (const SITE_PUBLIC_ORIGIN of [undefined, hosted.SITE_PUBLIC_ORIGIN]) {
      const config = loadConfig({ ...production, SITE_HOSTED_ENABLED, SITE_PUBLIC_ORIGIN });
      assert.equal(config.website?.hosted, false);
      assert.equal(config.website?.host, '127.0.0.1');
      assert.equal(config.website?.apiKey, undefined);
      assert.equal(websiteDeploymentMode(config), 'unconfigured');
      assert.equal(websitePublicOrigin(config), null);
      assert.equal(localWebsiteOrigin(config), null);
      assert.equal(publicationView(config, { revision: 1, published_version_id: 'saved-version', slug: 'sample-site' }).url, null);
    }
  }
  assert.throws(() => loadConfig({ ...production, SITE_PUBLIC_ORIGIN: 'http://localhost:4174' }), /生产 SITE_PUBLIC_ORIGIN 必须 HTTPS/);
});

test('开发、staging测试、生产显式启用得到相同hosted配置，443规范化', () => {
  for (const NODE_ENV of ['development', 'test', 'production']) {
    const config = loadConfig({ ...production, ...hosted, NODE_ENV, SITE_PUBLIC_ORIGIN: `${hosted.SITE_PUBLIC_ORIGIN}:443`, PORT: '4174' });
    assert.equal(config.website?.hosted, true);
    assert.equal(config.website?.host, '::');
    assert.equal(config.website?.port, 4174);
    assert.equal(config.website?.apiKey, undefined);
    assert.equal(websiteDeploymentMode(config), 'hosted');
    assert.equal(websitePublicOrigin(config), hosted.SITE_PUBLIC_ORIGIN);
    assert.equal(localWebsiteOrigin(config), hosted.SITE_PUBLIC_ORIGIN);
    const explicit = loadConfig({ ...production, ...hosted, NODE_ENV, HOST: '127.0.0.1', SITE_HOST: '0.0.0.0', SITE_PORT: '4180', PORT: '4000' });
    assert.equal(explicit.website?.host, '0.0.0.0');
    assert.equal(explicit.website?.port, 4180);
    assert.equal(explicit.port, 4000);
  }
});

test('托管必须显式origin，拒绝未知布尔值而不是自动降级', () => {
  for (const SITE_HOSTED_ENABLED of ['', 'TRUE', 'False', '1', '0', 'yes', ' true', 'false\n']) {
    assert.throws(() => loadConfig({ ...env, ...hosted, SITE_HOSTED_ENABLED }), /^Error: 无效配置 SITE_HOSTED_ENABLED$/);
  }
  for (const SITE_PUBLIC_ORIGIN of [undefined, '']) {
    assert.throws(() => loadConfig({ ...env, SITE_HOSTED_ENABLED: 'true', SITE_PUBLIC_ORIGIN }), /^Error: 缺少配置 SITE_PUBLIC_ORIGIN$/);
  }
  for (const SITE_HOST of ['', '::\n', 'http://host', 'host/path', 'host@other']) {
    assert.throws(() => loadConfig({ ...env, ...hosted, SITE_HOST }), /无效配置 SITE_HOST/);
  }
});

test('托管只允许独立公共DNS精确HTTPS，拒绝回环、IP、路径、凭据和非标准端口', () => {
  const invalidOrigins = [
    'http://sites.example.test', 'https://localhost', 'https://foo.localhost', 'https://localhost.example.local',
    'https://127.0.0.1', 'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.1.1',
    'https://169.254.169.254', 'https://203.0.113.10', 'https://[::1]', 'https://[fc00::1]',
    'https://0x7f000001', 'https://2130706433', 'https://127.1', 'https://service',
    'https://sites.local', 'https://sites.internal', 'https://sites.lan', 'https://sites.home',
    'https://bad_host.example.test', 'https://-bad.example.test', 'https://sites.example.test.',
    'https://sites.example.test/', 'https://sites.example.test/path', 'https://sites.example.test/../',
    'https://sites.example.test?', 'https://sites.example.test#', 'https://sites.example.test?query=1',
    'https://sites.example.test#fragment', 'https://name:secret@sites.example.test', 'https://@sites.example.test',
    'https://sites.example.test:4174', 'https://sites.example.test:444', ' https://sites.example.test',
    'https://SITES.example.test', env.APP_ORIGIN!, `${env.APP_ORIGIN}:443`,
  ];
  for (const SITE_PUBLIC_ORIGIN of invalidOrigins) {
    assert.throws(() => loadConfig({ ...env, ...hosted, SITE_PUBLIC_ORIGIN }), /SITE_PUBLIC_ORIGIN/, SITE_PUBLIC_ORIGIN);
  }
});

test('本地配置校验不因新增托管而放宽', () => {
  for (const SITE_PUBLIC_ORIGIN of ['https://localhost:4174', 'http://sites.example.test:4174',
    'http://localhost:4175', 'http://localhost:4174/', 'http://localhost:4174?query=1', env.APP_ORIGIN!]) {
    assert.throws(() => loadConfig({ ...env, SITE_PUBLIC_ORIGIN }), /站点|SITE_PUBLIC_ORIGIN/);
  }
  for (const SITE_PORT of ['0', '65536', '1.5', 'invalid']) assert.throws(() => loadConfig({ ...env, SITE_PORT }), /无效配置 SITE_PORT/);
});

test('启用和关闭托管都不绕过生产邮件、S3及密钥保护', () => {
  for (const SITE_HOSTED_ENABLED of ['true', 'false']) {
    const base = { ...production, ...hosted, SITE_HOSTED_ENABLED };
    assert.throws(() => loadConfig({ ...base, EMAIL_MODE: 'disabled' }), /EMAIL_MODE/);
    assert.throws(() => loadConfig({ ...base, POSTMARK_SERVER_TOKEN: undefined }), /POSTMARK_SERVER_TOKEN/);
    assert.throws(() => loadConfig({ ...base, EMAIL_MODE: 'smtp', SMTP_HOST: undefined }), /SMTP_HOST/);
    assert.throws(() => loadConfig({ ...base, STORAGE_MODE: 'local' }), /生产素材必须配置 S3/);
    assert.throws(() => loadConfig({ ...base, S3_BUCKET: undefined }), /S3_BUCKET/);
    assert.throws(() => loadConfig({ ...base, S3_REGION: undefined }), /S3_REGION/);
    assert.throws(() => loadConfig({ ...base, S3_ENDPOINT: 'http://localhost:9000' }), /S3 endpoint/);
    assert.throws(() => loadConfig({ ...base, TOKEN_PEPPER: 'short' }), /至少32字节/);
    assert.throws(() => loadConfig({ ...base, OUTBOX_ENCRYPTION_KEY: 'bad' }), /必须64位hex/);
  }
});

test('公共来源helper重新核验手工配置，不信任仅设置hosted的对象', () => {
  const config = loadConfig({ ...env, ...hosted });
  for (const publicOrigin of ['http://localhost:4174', 'https://foo.localhost', 'https://192.168.1.1',
    'https://sites.example.test/', config.appOrigin, 'malformed']) {
    const changed = replaceWebsite(config, { publicOrigin });
    assert.equal(websitePublicOrigin(changed), null);
    assert.equal(websiteDeploymentMode(changed), 'unconfigured');
  }
  assert.equal(websitePublicOrigin({ ...config, website: undefined }), null);
  assert.equal(websitePublicOrigin(replaceWebsite(config, { hosted: 'true' as unknown as boolean })), null);
  const local = loadConfig(env);
  for (const values of [{ publicOrigin: 'http://other.example.test:4174' }, { port: 4175 }, { publicOrigin: local.appOrigin }]) {
    assert.equal(websitePublicOrigin(replaceWebsite(local, values)), null);
  }
});

test('发布视图按当前模式输出，模式不匹配保留历史版本而不输出URL', () => {
  const row = { revision: 4, published_version_id: 'historical-version', slug: 'sample-site' };
  const config = loadConfig({ ...env, ...hosted });
  const published = publicationView(config, { ...row, deployment_mode: 'hosted' });
  assert.equal(published.url, `${hosted.SITE_PUBLIC_ORIGIN}/s/sample-site`);
  assert.equal(published.deployment_mode, 'hosted');
  assert.equal(publicationView(config, row).url, published.url);
  for (const deployment_mode of ['local', 'unconfigured'] as const) {
    assert.deepEqual(publicationView(config, { ...row, deployment_mode }), { ...row, url: null, deployment_mode: 'hosted' });
  }
  const local = loadConfig(env);
  assert.equal(publicationView(local, { ...row, deployment_mode: 'hosted' }).url, null);
  assert.equal(publicationView(local, { ...row, deployment_mode: 'local' }).url, 'http://localhost:4174/s/sample-site');
});

test('公共读取参数包含实际模式和owner，原校验和资格检查保留且不连接数据库', async () => {
  const html = '<main>synthetic</main>';
  const row = { restaurant_id: 'synthetic-restaurant', owner_user_id: 'synthetic-owner', slug: 'sample-site', revision: 1,
    version_id: 'synthetic-version', html, checksum: createHash('sha256').update(html).digest('hex'),
    snapshot: { assets: [] }, asset_ids: [], assets: [] } as unknown as PublicWebsite;
  const queries: unknown[][] = [];
  const db = { query: async (sql: string, values: unknown[]) => {
    assert.equal(sql, WEBSITE_PUBLIC_READ_QUERY);
    queries.push(values);
    return { rows: [row] };
  } } as unknown as Database;
  assert.equal((await readPublicWebsite(db, 'sample-site'))?.owner_user_id, 'synthetic-owner');
  assert.equal((await readPublicWebsite(db, 'sample-site', 'hosted'))?.version_id, row.version_id);
  assert.deepEqual(queries, [['sample-site', 'local'], ['sample-site', 'hosted']]);
  assert.equal(await readPublicWebsite(db, 'admin', 'hosted'), null);
  assert.equal(await readPublicWebsite(db, '../sample-site', 'hosted'), null);
  assert.equal(queries.length, 2);
  assert.match(WEBSITE_PUBLIC_READ_QUERY, /u\.id AS owner_user_id/);
  assert.match(WEBSITE_PUBLIC_READ_QUERY, /p\.deployment_mode=\$2/);
  for (const check of ["r.status IN ('draft','active')", "m.role='owner' AND m.status='active'",
    "u.status='active' AND u.email_verified_at IS NOT NULL", "a.status='ready'", "a.checksum=saved->>'checksum'"]) {
    assert.ok(WEBSITE_PUBLIC_READ_QUERY.includes(check));
  }
  row.checksum = '0'.repeat(64);
  await assert.rejects(readPublicWebsite(db, 'sample-site', 'hosted'), { code: 'WEBSITE_CHECKSUM_INVALID' });
  row.checksum = createHash('sha256').update(html).digest('hex');
  row.asset_ids = ['synthetic-missing-asset'];
  await assert.rejects(readPublicWebsite(db, 'sample-site', 'hosted'), { code: 'WEBSITE_MANIFEST_INVALID' });
});

test('015仅扩展发布模式CHECK，后续016和017不改015历史行或权限', () => {
  const migrations = loadMigrations();
  assert.equal(migrations.length, 32);
  assert.equal(migrations[14]?.version, '015_hosted_sites');
  assert.equal(migrations[15]?.version, '016_conversation_agent');
  assert.equal(migrations[16]?.version, '017_conversation_menu_sources');
  assert.equal(migrations[28]?.version, '029_website_domains');
  assert.equal(migrations[29]?.version, '030_monthly_plans');
  assert.equal(migrations[30]?.version, '031_platform_admin');
  assert.equal(migrations.at(-1)?.version, '032_platform_traffic');
  assert.equal(projectTables(migrations).length, 45);
  const sql = migrations[14]!.sql;
  assert.match(sql, /DROP CONSTRAINT website_publications_deployment_mode_check/);
  assert.match(sql, /ADD CONSTRAINT website_publications_deployment_mode_check\s+CHECK \(deployment_mode IN \('local','hosted','unconfigured'\)\)/);
  assert.equal(sql.split(';').filter(statement => statement.trim()).length, 2);
  assert.doesNotMatch(sql, /\b(?:UPDATE|INSERT|DELETE|TRIGGER|FUNCTION|GRANT|REVOKE)\b/i);
  for (const file of ['../scripts/migrate.ts', './recovery-all.ts']) {
    assert.ok(readFileSync(new URL(file, import.meta.url), 'utf8').includes("'014_calendar_credit_guards', '015_hosted_sites'"));
  }
});
