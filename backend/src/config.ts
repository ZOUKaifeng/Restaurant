import { loadPaymentConfig, type PaymentConfig } from './payment-config.js';
import { loadDomainConfig, type DomainConfig } from './domain-config.js';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Config {
  domains?: DomainConfig;
  payments?: PaymentConfig;
  nodeEnv: 'development' | 'test' | 'production';
  databaseUrl: string;
  migrationDatabaseUrl?: string;
  appOrigin: string;
  adminOrigin?: string;
  host: string;
  port: number;
  tokenPepper: string;
  cursorSecret: string;
  outboxEncryptionKey: string;
  storageMode: 'local' | 's3';
  storageLocalRoot: string;
  s3?: { region: string; bucket: string; endpoint?: string; forcePathStyle: boolean };
  website?: { apiKey?: string; baseUrl: string; model: string; publicOrigin: string; port: number; host: string; hosted?: boolean; baseDomain?: string };
  photo?: { project: string; location: string; model: string };
  emailMode: 'disabled' | 'smtp' | 'postmark';
  smtp?: { host: string; port: number; secure: boolean; user: string; pass: string; from: string };
  postmark?: { serverToken: string; from: string };
}

function parseConfigUrl(value: string, key: 'DATABASE_URL' | 'MIGRATION_DATABASE_URL' | 'APP_ORIGIN' | 'S3_ENDPOINT' | 'SITE_PUBLIC_ORIGIN'): URL {
  try { return new URL(value); }
  catch { throw new Error(`无效配置 ${key}`); }
}

export type WebsiteDeploymentMode = 'local' | 'hosted' | 'unconfigured';

function hostedWebsiteOrigin(value: string, appOrigin: string): string | null {
  try {
    const url = new URL(value);
    const labels = url.hostname.split('.');
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.origin === appOrigin ||
        (value !== url.origin && value !== `${url.origin}:443`) || url.hostname.length > 253 || labels.length < 2 ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        !/[a-z]/.test(labels.at(-1)!) || /(?:^|\.)(?:localhost|local|internal|lan|home)$/.test(url.hostname)) return null;
    return url.origin;
  } catch { return null; }
}

export function websitePublicOrigin(config: Config): string | null {
  const website = config.website;
  if (!website || (website.hosted !== undefined && typeof website.hosted !== 'boolean')) return null;
  if (website.hosted === true) return hostedWebsiteOrigin(website.publicOrigin, config.appOrigin);
  if (config.nodeEnv === 'production') return null;
  try {
    const url = new URL(website.publicOrigin);
    if (url.protocol !== 'http:' || url.origin !== website.publicOrigin || url.username || url.password ||
        url.origin === config.appOrigin || !['localhost', '127.0.0.1'].includes(url.hostname) ||
        Number(url.port) !== website.port) return null;
    return url.origin;
  } catch { return null; }
}

export function websiteDeploymentMode(config: Config): WebsiteDeploymentMode {
  if (!websitePublicOrigin(config)) return 'unconfigured';
  return config.website?.hosted === true ? 'hosted' : 'local';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parseServiceConfig(env);
}
// The public Sites process only queues reservation messages. It has no reason to
// hold provider/model credentials; backend and mail keep their production checks.
export function loadSitesConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parseServiceConfig({ ...env, EMAIL_MODE: 'disabled', DEEPSEEK_API_KEY: undefined }, true);
}
function parseServiceConfig(env: NodeJS.ProcessEnv, sitesOnly = false): Config {
  const required = (key: string): string => {
    const value = env[key];
    if (!value) throw new Error(`缺少配置 ${key}`);
    return value;
  };
  const number = (key: string, fallback: number): number => {
    const raw = env[key] ?? String(fallback);
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) throw new Error(`无效配置 ${key}`);
    return Number(raw);
  };
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(nodeEnv)) throw new Error('无效配置 NODE_ENV');
  const databaseUrl = required('DATABASE_URL');
  validateDatabaseUrl(databaseUrl);
  if (env.MIGRATION_DATABASE_URL) validateDatabaseUrl(env.MIGRATION_DATABASE_URL, 'MIGRATION_DATABASE_URL');
  const origin = required('APP_ORIGIN');
  const parsed = parseConfigUrl(origin, 'APP_ORIGIN');
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password) throw new Error('APP_ORIGIN 必须为精确 origin');
  if (nodeEnv === 'production' && parsed.protocol !== 'https:') throw new Error('生产 APP_ORIGIN 必须 HTTPS');
  const tokenPepper = required('TOKEN_PEPPER');
  const cursorSecret = required('CURSOR_SECRET');
  const outboxEncryptionKey = required('OUTBOX_ENCRYPTION_KEY');
  if (Buffer.byteLength(tokenPepper) < 32 || Buffer.byteLength(cursorSecret) < 32) throw new Error('TOKEN_PEPPER/CURSOR_SECRET 至少32字节');
  if (!/^[a-fA-F0-9]{64}$/.test(outboxEncryptionKey)) throw new Error('OUTBOX_ENCRYPTION_KEY 必须64位hex');
  const emailMode = env.EMAIL_MODE ?? (nodeEnv === 'production' ? 'smtp' : 'disabled');
  if (!['disabled', 'smtp', 'postmark'].includes(emailMode) || (nodeEnv === 'production' && emailMode === 'disabled' && !sitesOnly)) throw new Error('无效配置 EMAIL_MODE');
  let smtp: Config['smtp'], postmark: Config['postmark'];
  if (emailMode === 'smtp') {
    const secure = env.SMTP_SECURE ?? 'true';
    if (!['true', 'false'].includes(secure)) throw new Error('无效配置 SMTP_SECURE');
    smtp = { host: required('SMTP_HOST'), port: number('SMTP_PORT', 465), secure: secure === 'true', user: required('SMTP_USER'), pass: required('SMTP_PASS'), from: required('SMTP_FROM') };
    if (/[\r\n]/.test(smtp.from) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtp.from)) throw new Error('无效配置 SMTP_FROM');
  } else if (emailMode === 'postmark') {
    const serverToken = required('POSTMARK_SERVER_TOKEN'), from = required('SMTP_FROM');
    if (!/^[\x21-\x7e]{1,512}$/.test(serverToken) || /^(POSTMARK_API_TEST|CHANGE_ME)$/i.test(serverToken)) throw new Error('无效配置 POSTMARK_SERVER_TOKEN');
    if (from.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(from)) throw new Error('无效配置 SMTP_FROM');
    postmark = { serverToken, from };
  }
  const storageMode = env.STORAGE_MODE ?? (nodeEnv === 'production' ? 's3' : 'local');
  if (!['local', 's3'].includes(storageMode) || (nodeEnv === 'production' && storageMode !== 's3')) throw new Error('生产素材必须配置 S3，不能回退本地存储');
  const backendRoot = fileURLToPath(new URL(existsSync(new URL('../contracts', import.meta.url)) ? '../' : '../../', import.meta.url));
  const storageLocalRoot = resolve(backendRoot, env.STORAGE_LOCAL_ROOT ?? '../.workbuddy/runtime/assets');
  let s3: Config['s3'];
  if (storageMode === 's3' || env.S3_BUCKET) {
    const region = required('S3_REGION'), bucket = required('S3_BUCKET');
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z0-9-]{3,64}$/.test(region)) throw new Error('无效 S3 配置');
    const endpoint = env.S3_ENDPOINT;
    if (endpoint) {
      const address = parseConfigUrl(endpoint, 'S3_ENDPOINT');
      const localDevelopment = nodeEnv !== 'production' && address.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(address.hostname);
      if ((address.protocol !== 'https:' && !localDevelopment) || address.username || address.password || address.search || address.hash) throw new Error('无效 S3 endpoint');
    }
    const pathStyle = env.S3_FORCE_PATH_STYLE ?? 'false';
    if (!['true', 'false'].includes(pathStyle)) throw new Error('无效 S3_FORCE_PATH_STYLE');
    s3 = { region, bucket, endpoint, forcePathStyle: pathStyle === 'true' };
  }
  const baseUrl = env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
  if (baseUrl !== 'https://api.deepseek.com') throw new Error('本轮仅允许已核验的 DeepSeek 官方接口，禁止向未知主机发送密钥');
  const model = env.DEEPSEEK_MODEL ?? 'deepseek-flash';
  if (model !== 'deepseek-flash') throw new Error('本轮指定 DeepSeek V4.1 Flash，model 必须 deepseek-flash');
  const hostedFlag = env.SITE_HOSTED_ENABLED ?? 'false';
  if (!['true', 'false'].includes(hostedFlag)) throw new Error('无效配置 SITE_HOSTED_ENABLED');
  const hosted = hostedFlag === 'true';
  const sitePort = number('SITE_PORT', 4174);
  // Railway routes public traffic and deployment health checks to $PORT. A Sites
  // process listening on a different SITE_PORT would never receive either.
  if (sitesOnly && hosted && env.PORT !== undefined && Number(env.PORT) !== sitePort)
    throw new Error('托管站点 PORT 与 SITE_PORT 必须一致');
  let publicOrigin = hosted ? required('SITE_PUBLIC_ORIGIN') : env.SITE_PUBLIC_ORIGIN ?? `http://localhost:${sitePort}`;
  const publicAddress = parseConfigUrl(publicOrigin, 'SITE_PUBLIC_ORIGIN');
  if (hosted) {
    const hostedOrigin = hostedWebsiteOrigin(publicOrigin, origin);
    if (!hostedOrigin) throw new Error('SITE_PUBLIC_ORIGIN 必须为独立公共 DNS 主机的精确 HTTPS origin');
    publicOrigin = hostedOrigin;
  } else {
    if (publicAddress.origin !== publicOrigin || publicAddress.username || publicAddress.password || publicOrigin === origin ||
        !['http:', 'https:'].includes(publicAddress.protocol)) throw new Error('SITE_PUBLIC_ORIGIN 必须为独立站点 origin');
    if (nodeEnv !== 'production' && (!['localhost', '127.0.0.1'].includes(publicAddress.hostname) || publicAddress.protocol !== 'http:' || Number(publicAddress.port) !== sitePort)) throw new Error('本轮本地站点只允许独立端口的回环 HTTP 地址');
    if (nodeEnv === 'production' && env.SITE_PUBLIC_ORIGIN !== undefined && publicAddress.protocol !== 'https:') throw new Error('生产 SITE_PUBLIC_ORIGIN 必须 HTTPS');
  }
  const siteHost = env.SITE_HOST ?? (hosted ? '::' : '127.0.0.1');
  if (!siteHost || /[\s/@?#\\]/.test(siteHost)) throw new Error('无效配置 SITE_HOST');
  let photo: Config['photo'];
  if (!sitesOnly && env.GOOGLE_CLOUD_PROJECT) {
    const project = env.GOOGLE_CLOUD_PROJECT, location = env.GOOGLE_CLOUD_LOCATION ?? 'global';
    const photoModel = env.GOOGLE_IMAGE_MODEL ?? 'gemini-nano-banana-3';
    if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(project) || !/^(global|[a-z]+-[a-z]+[0-9])$/.test(location) ||
      !/^gemini-[a-z0-9.-]+$/.test(photoModel)) throw new Error('无效 Google 图片配置');
    photo = { project, location, model: photoModel };
  }
  const website = { apiKey: env.DEEPSEEK_API_KEY, baseUrl, model, publicOrigin, port: sitePort, host: siteHost, hosted, baseDomain: env.SITE_BASE_DOMAIN };
  // A local-only /admin preview uses a separate cookie. Production requires an
  // explicitly configured HTTPS host, distinct from both merchant and public sites.
  const localAdmin = nodeEnv === 'development' && ['localhost','127.0.0.1'].includes(parsed.hostname);
  const adminOrigin = sitesOnly ? undefined : env.ADMIN_ORIGIN || (localAdmin ? origin : undefined);
  if (adminOrigin && !(localAdmin && adminOrigin === origin)) {
    const admin = hostedWebsiteOrigin(adminOrigin, origin);
    if (!admin || admin !== adminOrigin || new URL(admin).hostname === parsed.hostname ||
        new URL(admin).hostname === publicAddress.hostname) throw new Error('ADMIN_ORIGIN 必须为独立的 HTTPS 管理域名');
  }
  const domains = loadDomainConfig(env, sitesOnly);
  if (domains && !hosted) throw new Error('自定义域名需要开启 SITE_HOSTED_ENABLED');
  const payments = sitesOnly ? undefined : loadPaymentConfig(env);
  return { domains, payments, adminOrigin, nodeEnv: nodeEnv as Config['nodeEnv'], databaseUrl, migrationDatabaseUrl: env.MIGRATION_DATABASE_URL, appOrigin: origin, host: env.HOST ?? '127.0.0.1', port: number('PORT', 4000), tokenPepper, cursorSecret, outboxEncryptionKey, storageMode: storageMode as Config['storageMode'], storageLocalRoot, s3, website, photo, emailMode: emailMode as Config['emailMode'], smtp, postmark };
}

export function validateDatabaseUrl(value: string, key: 'DATABASE_URL' | 'MIGRATION_DATABASE_URL' = 'DATABASE_URL'): void {
  const url = parseConfigUrl(value, key);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || url.pathname.length < 2) throw new Error('无效 PostgreSQL URL');
}
