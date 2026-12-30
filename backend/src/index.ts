import { SandboxClient } from './paypal-client.js';
import { reconcileBatch } from './paypal-settlement.js';
import { runDomainChecks } from './website-domains.js';
import { databaseDiagnostics } from './database-diagnostics.js';
import { cleanupPhotos } from './photos.js';
import { loadConfig } from './config.js';
import { assertAppDatabase, createPool } from './db.js';
import { createApp } from './app.js';
import { runWebsiteJobs } from './website-worker.js';
import { runMenuJobs } from './menu-worker.js';
import { runConversationBatch } from './conversation-worker.js';
import { closeInterruptedAiCalls } from './ai-metering.js';
import { startupFailureLine, type StartupStage } from './startup-diagnostics.js';

let startupStage: StartupStage = 'CONFIG';

async function main(): Promise<void> {
  const config = loadConfig();
  startupStage = 'DATABASE_CONFIG';
  const pool = createPool(config.databaseUrl);
  startupStage = 'APP_SETUP';
  const app = createApp({ pool, config });
  const paypal = config.payments?.sandbox && new SandboxClient(config.payments.sandbox);
  let paymentFlight:Promise<void>|undefined;
  let lastPaymentCheck=0;
  let lastTrafficCleanup = 0;
  let lastPhotoCleanup = 0;
  let lastDomainCheck = 0;
  let domainFlight: Promise<void> | undefined;
  let stopping = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let flight: Promise<void> | undefined;
  let conversationFlight: Promise<void> | undefined;
  app.addHook('onClose', async () => {
    stopping = true;
    if (timer) clearInterval(timer);
    await Promise.all([flight, conversationFlight, domainFlight, paymentFlight]);
    await pool.end();
  });
  const work = () => {
    if (stopping) return;
    if (paypal && !paymentFlight && Date.now()-lastPaymentCheck>60000) {
      lastPaymentCheck=Date.now();
      paymentFlight=reconcileBatch(pool,paypal).catch(()=>{process.stderr.write('PayPal 沙箱对账暂未完成，稍后重试\n');})
        .finally(()=>{paymentFlight=undefined;});
    }
    if (!domainFlight && Date.now() - lastDomainCheck > 60000) {
      lastDomainCheck = Date.now();
      domainFlight = runDomainChecks(pool, config).catch(() => { process.stderr.write('域名检查暂未完成，将自动重试\n'); }).finally(() => { domainFlight = undefined; });
    }
    if (!conversationFlight) {
      conversationFlight = runConversationBatch(pool, config).then(() => {}).catch(() => {
        process.stderr.write('对话任务处理异常；持久回执保留，中断调用不自动重发\n');
      }).finally(() => { conversationFlight = undefined; });
    }
    if (!flight) {
      flight = (async () => {
        await closeInterruptedAiCalls(pool);
        if (Date.now() - lastTrafficCleanup > 3600000) {
          lastTrafficCleanup = Date.now();
          await pool.query("DELETE FROM platform_traffic WHERE occurred_at < now()-interval '120 days'")
            .catch(() => process.stderr.write('平台流量清理未完成，下次重试\n'));
        }
        if (Date.now() - lastPhotoCleanup > 60000) {
          lastPhotoCleanup = Date.now();
          await cleanupPhotos(pool, config).catch(() => { process.stderr.write('图片候选清理暂未完成，将在下次清理时重试\n'); });
        }
        await runMenuJobs(pool, config); await runWebsiteJobs(pool, config);
      })().catch(() => {
        process.stderr.write('网页任务处理异常；持久任务将按租约核查，不自动重复计费\n');
      }).finally(() => { flight = undefined; });
    }
  };
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try { await app.close(); } catch { process.stderr.write('后端关闭失败\n'); process.exitCode = 1; }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    startupStage = 'DATABASE_READY';
    await assertAppDatabase(pool);
    await pool.query('SELECT id FROM website_jobs LIMIT 0');
    await pool.query('SELECT id FROM menu_jobs LIMIT 0');
    await pool.query('SELECT id FROM ai_model_calls LIMIT 0');
    await pool.query('SELECT id FROM analytics_events LIMIT 0');
    await pool.query('SELECT id FROM billing_plan_versions LIMIT 0');
    await pool.query('SELECT id FROM billing_subscriptions LIMIT 0');
    await pool.query('SELECT version_id FROM website_version_sources LIMIT 0');
    await pool.query('SELECT id FROM website_content_actions LIMIT 0');
    await pool.query('SELECT id FROM conversation_turns LIMIT 0');
    await pool.query('SELECT id FROM conversation_actions LIMIT 0');
    await pool.query('SELECT id FROM conversation_events LIMIT 0');
    await pool.query('SELECT id FROM conversation_calls LIMIT 0');
    await pool.query('SELECT id FROM photo_candidates LIMIT 0');
    startupStage = 'LISTEN';
    await app.listen({ host: config.host, port: config.port });
    timer = setInterval(work, 1500);
    timer.unref();
    work();
  } catch (error) {
    process.stderr.write(startupFailureLine(startupStage, error));
    if (startupStage === 'DATABASE_READY') process.stderr.write(await databaseDiagnostics(pool, Boolean(config.domains)));
    await shutdown();
    process.exitCode = 1;
  }
}
main().catch(error => { process.stderr.write(startupFailureLine(startupStage, error)); process.exitCode = 1; });
