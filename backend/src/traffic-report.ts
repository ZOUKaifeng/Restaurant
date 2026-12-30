import type { PoolClient } from 'pg';
import { ApiError } from './errors.js';
import type { Config } from './config.js';

const day = 86400000;
function parseDay(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ApiError(400);
  const t = Date.parse(value+'T00:00:00Z');
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0,10)!==value) throw new ApiError(400);
  return t;
}
export async function trafficReport(db: PoolClient, config: Config, body: object) {
  const {from,to} = body as Record<string,unknown>;
  if (Object.keys(body).some(k=>!['from','to'].includes(k))) throw new ApiError(400);
  const today = Math.floor(Date.now()/day)*day;
  const first = from===undefined && to===undefined ? today-6*day : parseDay(from);
  const last = from===undefined && to===undefined ? today : parseDay(to);
  if (first>last || last>today || first<today-89*day) throw new ApiError(400);
  const bounds = [new Date(first),new Date(last+day)];
  const args = [...bounds,config.nodeEnv==='production'?'production':'local_test'];
  const start = (await db.query("SELECT min(occurred_at) AS first_seen FROM platform_traffic WHERE page<>'signup'")).rows[0].first_seen;
  // UTC windows are half-open. Never derive weekly uniques by summing daily uniques.
  const totals = (await db.query(`WITH activity AS (
    SELECT visitor,account,occurred_at,page FROM platform_traffic
    WHERE occurred_at>=least($1::timestamptz,$2::timestamptz-interval '30 days') AND occurred_at<$2
  ), browsers AS (
    SELECT visitor, min(occurred_at) FILTER(WHERE page<>'signup') AS viewed,
      max(occurred_at) FILTER(WHERE page='signup') AS registered
    FROM activity WHERE occurred_at>=$1 GROUP BY visitor
  )
  SELECT count(*) FILTER(WHERE occurred_at>=$1 AND page<>'signup')::int AS pv,
    (SELECT count(*)::int FROM browsers WHERE viewed IS NOT NULL) AS uv,
    (SELECT count(*)::int FROM browsers WHERE registered>=viewed) AS converted,
    count(DISTINCT account) FILTER(WHERE occurred_at >= $2-interval '1 day')::int AS dau,
    count(DISTINCT account) FILTER(WHERE occurred_at >= $2-interval '7 days')::int AS wau,
    count(DISTINCT account) FILTER(WHERE occurred_at >= $2-interval '30 days')::int AS mau
    FROM activity`,bounds)).rows[0];
  const days = (await db.query(`WITH dates AS (
      SELECT generate_series($1::timestamptz AT TIME ZONE 'UTC',($2::timestamptz AT TIME ZONE 'UTC')-interval '1 day',interval '1 day') AS d
    ), main AS (
      SELECT date_trunc('day',occurred_at AT TIME ZONE 'UTC') AS d,count(*)::int pv,
        count(DISTINCT visitor)::int uv,count(DISTINCT account)::int active
      FROM platform_traffic WHERE occurred_at>=$1 AND occurred_at<$2 AND page<>'signup' GROUP BY 1
    ), sites AS (
      SELECT date_trunc('day',occurred_at AT TIME ZONE 'UTC') AS d,
        count(*) FILTER(WHERE event_type='page_view')::int site_pv,
        count(*) FILTER(WHERE event_type='reservation_form_view')::int forms
      FROM analytics_events WHERE namespace=$3 AND occurred_at>=$1 AND occurred_at<$2 GROUP BY 1
    )
    SELECT to_char(d,'YYYY-MM-DD') AS day,coalesce(pv,0) pv,coalesce(uv,0) uv,coalesce(active,0) active,
      coalesce(site_pv,0) site_pv,coalesce(forms,0) forms
    FROM dates LEFT JOIN main USING(d) LEFT JOIN sites USING(d) ORDER BY d`,args)).rows;
  const segments = (await db.query(`SELECT dimension,key,count(*)::int AS views FROM platform_traffic
    CROSS JOIN LATERAL (VALUES ('channel',channel),('device',device),('country',country),('page',page)) s(dimension,key)
    WHERE occurred_at>=$1 AND occurred_at<$2 AND page<>'signup'
    GROUP BY dimension,key ORDER BY views DESC,key`,bounds)).rows;
  const sites = (await db.query(`SELECT r.name, count(*) FILTER(WHERE event_type='page_view')::int AS views,
    count(*) FILTER(WHERE event_type='reservation_click')::int AS clicks,
    count(*) FILTER(WHERE event_type='reservation_form_view')::int AS forms
    FROM analytics_events e JOIN restaurants r ON e.restaurant_id=r.id
    WHERE e.namespace=$3 AND occurred_at>=$1 AND occurred_at<$2
    GROUP BY r.id,r.name ORDER BY views DESC,forms DESC,r.id LIMIT 10`,args)).rows;
  // Keep the account cohort separate from optional anonymous browser tracking.
  const cohort = (await db.query(`WITH signups AS (
    SELECT u.id,u.email_verified_at IS NOT NULL verified,EXISTS(
      SELECT FROM billing_accounts b JOIN billing_subscriptions s ON b.id=s.billing_account_id
      WHERE b.owner_user_id=u.id AND s.paid_through IS NOT NULL
    ) paid FROM users u WHERE u.created_at>=$1 AND u.created_at<$2
  ), stages AS (
    SELECT u.id,u.verified,u.paid,count(r.id)>0 created,bool_or(p.published_version_id IS NOT NULL) published
    FROM signups u LEFT JOIN restaurants r ON r.created_by_user_id=u.id
      LEFT JOIN website_publications p ON p.restaurant_id=r.id GROUP BY u.id,u.verified,u.paid
  )
  SELECT count(*)::int registered,count(*) FILTER(WHERE verified)::int verified,
    count(*) FILTER(WHERE verified AND created)::int created,
    count(*) FILTER(WHERE verified AND published)::int published,
    count(*) FILTER(WHERE verified AND published AND paid)::int paid FROM stages`,bounds)).rows[0];
  const retention = (await db.query(`WITH active_days AS (
    SELECT DISTINCT account,(occurred_at AT TIME ZONE 'UTC')::date AS d
    FROM platform_traffic WHERE occurred_at>=$1 AND occurred_at<$2 AND account IS NOT NULL
  ), first_visit AS (
    SELECT account,min(d) d FROM active_days GROUP BY account
  )
  SELECT n, count(*)::int eligible,count(a.account)::int returned
  FROM first_visit f CROSS JOIN (VALUES (1),(7)) t(n)
  LEFT JOIN active_days a ON a.account=f.account AND a.d=f.d+n
  WHERE f.d+n < least(($2::timestamptz AT TIME ZONE 'UTC')::date,(now() AT TIME ZONE 'UTC')::date)
  GROUP BY n`,bounds)).rows;
  return { traffic: {start,days,totals,segments,sites,cohort,retention} };
}
