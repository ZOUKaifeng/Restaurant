import { trafficReport } from './traffic-report.js';
import type { PoolClient } from 'pg';
import { websiteDeploymentMode, type Config } from './config.js';
import { ApiError } from './errors.js';

// Fixed projections only. Never serialize a model response, customer details,
// DNS verification material, audit payloads or service credentials.
const userFields = `u.id,u.email,u.display_name,u.status,u.platform_role,u.created_at,u.last_login_at,
  (SELECT count(*)::int FROM restaurant_members m WHERE m.user_id=u.id AND m.status='active' AND m.role='owner') AS restaurants`;
const aiCalls = `SELECT id,restaurant_id,feature,call_status AS status,total_tokens,usage_status,created_at,elapsed_ms
    FROM ai_model_calls
  UNION ALL
    SELECT id,restaurant_id,'conversation',status,total_tokens,usage_status,created_at,elapsed_ms FROM conversation_calls`;

async function overview(db: PoolClient) {
  const metrics = (await db.query(`SELECT
    (SELECT count(*)::int FROM users) AS users,
    (SELECT count(*)::int FROM restaurants) AS restaurants,
    (SELECT count(*)::int FROM website_publications WHERE published_version_id IS NOT NULL) AS published,
    (SELECT count(*)::int FROM billing_subscriptions WHERE status='active') AS subscriptions,
    (SELECT count(*)::int FROM users WHERE status='pending_verification') AS pending_users,
    (SELECT count(*)::int FROM website_domains WHERE status='pending') AS pending_domains,
    (SELECT count(*)::int FROM website_domains WHERE status='error') AS error_domains,
    (SELECT count(*)::int FROM (${aiCalls}) c WHERE status='failed' AND created_at>=now()-interval '24 hours') AS failed_calls`)).rows[0];
  const days = (await db.query(`WITH bounds AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today),
    days AS (SELECT today-n AS day FROM bounds,generate_series(0,29) n),
    registrations AS (SELECT (created_at AT TIME ZONE 'UTC')::date AS day,count(*)::int AS users
      FROM users WHERE created_at>=((SELECT today-29 FROM bounds)::timestamp AT TIME ZONE 'UTC') GROUP BY 1),
    venues AS (SELECT (created_at AT TIME ZONE 'UTC')::date AS day,count(*)::int AS restaurants
      FROM restaurants WHERE created_at>=((SELECT today-29 FROM bounds)::timestamp AT TIME ZONE 'UTC') GROUP BY 1)
    SELECT to_char(day,'YYYY-MM-DD') AS day,coalesce(users,0) AS users,coalesce(restaurants,0) AS restaurants
    FROM days LEFT JOIN registrations USING(day) LEFT JOIN venues USING(day) ORDER BY day`)).rows;
  const latest = (await db.query(`SELECT ${userFields} FROM users u ORDER BY u.created_at DESC,u.id DESC LIMIT 5`)).rows;
  return { metrics, days, latest };
}

// Every list has stable ordering and uses bound values for literal text searches,
// optional status filtering and pagination. The client cannot supply SQL identifiers.
const lists = {
  users: `SELECT ${userFields} FROM users u
    WHERE strpos(lower(concat_ws(' ',u.email,u.display_name,u.id)),lower($1))>0`,
  restaurants: `SELECT r.id,r.name,r.status,r.city,r.country_code,r.created_at,r.reservation_enabled,u.email
    FROM restaurants r LEFT JOIN restaurant_members m ON m.restaurant_id=r.id AND m.role='owner' AND m.status='active'
    LEFT JOIN users u ON u.id=m.user_id
    WHERE strpos(lower(concat_ws(' ',r.name,r.id,u.email,r.city)),lower($1))>0`,
  websites: `SELECT r.id,r.name,p.slug,d.hostname,v.version_number,pv.version_number AS published_version,
      CASE WHEN pv.id IS NULL THEN 'draft' ELSE 'published' END AS status,
      greatest(v.created_at,p.updated_at) AS created_at
    FROM (SELECT DISTINCT ON (restaurant_id) restaurant_id,version_number,created_at FROM website_versions
      ORDER BY restaurant_id,version_number DESC) v
    JOIN restaurants r ON r.id=v.restaurant_id LEFT JOIN website_publications p ON p.restaurant_id=r.id
    LEFT JOIN website_versions pv ON pv.id=p.published_version_id LEFT JOIN website_domains d ON d.restaurant_id=r.id
    WHERE strpos(lower(concat_ws(' ',r.name,r.id,p.slug,d.hostname)),lower($1))>0`,
  domains: `SELECT d.id,r.name,d.hostname,d.status,d.ssl_status,d.ownership_verified,d.dns_verified,d.checked_at,d.created_at
    FROM website_domains d JOIN restaurants r ON r.id=d.restaurant_id
    WHERE strpos(lower(concat_ws(' ',r.name,d.hostname)),lower($1))>0`,
  usage: `SELECT c.id,r.name,c.feature,c.status,c.usage_status,c.total_tokens,c.elapsed_ms,c.created_at
    FROM (${aiCalls}) c JOIN restaurants r ON r.id=c.restaurant_id
    WHERE strpos(lower(concat_ws(' ',r.name,c.feature,c.id)),lower($1))>0`,
  credits: `SELECT p.id,u.email,p.kind,p.starts_at,p.ends_at,p.created_at,
      p.granted_tokens,p.consumed_tokens,p.reserved_tokens,p.available_tokens,
      CASE WHEN p.ends_at<=now() THEN 'expired' WHEN p.starts_at>now() THEN 'upcoming' ELSE 'current' END AS status
    FROM ai_quota_periods p JOIN billing_accounts b ON b.id=p.billing_account_id JOIN users u ON u.id=b.owner_user_id
    WHERE strpos(lower(concat_ws(' ',u.email,p.id)),lower($1))>0`,
  payments: `SELECT c.id::text||coalesce(' / '||r.transaction_id,'') AS id,u.email,c.name,c.kind,
      coalesce(r.status,c.status) AS status,c.status AS checkout_status,c.amount_minor,c.credits,
      coalesce(r.paid_at,c.created_at) AS created_at,r.expires_at
    FROM paypal_checkouts c JOIN billing_accounts a ON a.id=c.account_id JOIN users u ON u.id=a.owner_user_id
    LEFT JOIN paypal_receipts r ON r.checkout_id=c.id
    WHERE strpos(lower(concat_ws(' ',u.email,c.name,c.id,r.transaction_id)),lower($1))>0`,
  subscriptions: `SELECT s.id,u.email,p.name,s.status,s.period_end,s.paid_through,s.created_at,v.amount_minor,v.interval
    FROM billing_subscriptions s JOIN billing_accounts b ON b.id=s.billing_account_id JOIN users u ON u.id=b.owner_user_id
    JOIN billing_plan_versions p ON p.id=s.plan_version_id JOIN billing_price_versions v ON v.id=s.price_version_id
    WHERE strpos(lower(concat_ws(' ',u.email,p.name,s.id)),lower($1))>0`,
  audit: `SELECT l.id,l.actor_type,u.email,l.action,l.entity_type,l.entity_id,l.outcome AS status,l.created_at
    FROM audit_logs l LEFT JOIN users u ON u.id=l.actor_user_id
    WHERE strpos(lower(concat_ws(' ',u.email,l.action,l.entity_id,l.actor_type)),lower($1))>0`,
};

async function system(db: PoolClient, config: Config) {
  const queues = (await db.query(`SELECT
    (SELECT count(*)::int FROM email_outbox WHERE status IN ('queued','sending')) AS mail,
    (SELECT count(*)::int FROM website_jobs WHERE status IN ('queued','running')) AS website,
    (SELECT count(*)::int FROM menu_jobs WHERE status IN ('queued','running')) AS menu,
    (SELECT count(*)::int FROM conversation_turns WHERE status IN ('queued','running')) AS conversation,
    (SELECT count(*)::int FROM photo_candidates WHERE status IN ('queued','running')) AS photo`)).rows[0];
  return { queues, services: {
    database: 'connected', storage: config.storageMode, mail: config.emailMode,
    websites: websiteDeploymentMode(config), domains: !!config.domains?.apiToken,
    model: !!config.website?.apiKey, photos: !!config.photo, paypal: config.payments?.status ?? 'disabled',
  } };
}

const pageSize = 20;
export async function adminReport(db: PoolClient, config: Config, section: string, body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400);
  if (section === 'traffic') return trafficReport(db,config,body);
  if (section === 'overview' || section === 'system') {
    if (Object.keys(body).length) throw new ApiError(400);
    return section === 'overview' ? overview(db) : system(db, config);
  }
  if (!Object.hasOwn(lists,section)) throw new ApiError(404);
  const { page = 1, search = '', status = '', recent = false } = body as Record<string,unknown>;
  if (Object.keys(body).some(key => !['page','search','status','recent'].includes(key)) ||
      typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > 100000 ||
      typeof search !== 'string' || search.length > 120 || /[\u0000-\u001f]/.test(search) ||
      typeof status !== 'string' || !/^[a-z_]{0,32}$/.test(status) ||
      typeof recent !== 'boolean' || (recent && section !== 'usage')) throw new ApiError(400);
  const query = lists[section as keyof typeof lists];
  const { rows } = await db.query(`SELECT * FROM (${query}) report
    WHERE ($2='' OR status=$2) AND (NOT $3::boolean OR created_at>=now()-interval '24 hours')
    ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`, [search.trim(),status,recent,pageSize+1,(page-1)*pageSize]);
  return { rows: rows.slice(0,pageSize), page, has_more: rows.length > pageSize };
}
