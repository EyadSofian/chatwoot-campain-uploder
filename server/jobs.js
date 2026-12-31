import { randomUUID } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import {
  buildCampaignMarkerChanges,
  getCampaignMarkerTtlSeconds,
  getCampaignPendingMarkerTtlSeconds,
  pickCampaignOwnedAttributes
} from './campaignMarkers.js';
import { updateCampaignAttributes } from './campaignAttributeWriter.js';
import {
  normalizeReplyRoutingRules,
  resolveReplyRoutingRule,
} from './replyRoutingRules.js';
import {
  extractTemplateVariables,
  findApprovedTemplateDefinition,
  listApprovedTemplateNames,
  normalizeTemplateVariableKey,
  parseParamMap,
} from './templateParams.js';
import {
  classifyScheduledJob,
  getScheduledJobMaxLateMs,
  parseScheduledAt,
} from './scheduledJobs.js';
import { CMRP_WORKFLOW_ID, isCmrpWebinarOptedIn } from './cmrpWebinar.js';
import { findApprovedMetaTemplate } from './metaTemplate.js';
import { checkCampaignSize, createMessageQuota, MessageQuotaError, messageLimitsEnabled } from './messageQuota.js';

const DATA_DIR = process.env.JOBS_DIR || path.join(process.cwd(), 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const messageQuota = createMessageQuota(DATA_DIR);
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const PERMANENT_WA_ERRORS = new Set([
  131047, 131048, 131049, 131051, 131052, 131053,
  132000, 132001, 132005, 132007, 132012, 132015, 132016,
  133000, 133004, 133005, 133006, 133008, 133009, 133010,
]);
const RETRYABLE_WA_ERRORS = new Set([131026]);

const MISSING_TOKEN_ERROR = 'CHATWOOT_API_TOKEN is not configured on the server. Set it in the environment variables and redeploy.';
const activeJobs = new Map();
const queueChains = new Map();
const maxParallelSendQueues = clampInt(process.env.MAX_PARALLEL_SEND_QUEUES || process.env.MAX_PARALLEL_JOB_QUEUES || 3, 1, 8);
const maxParallelContactQueues = clampInt(process.env.MAX_PARALLEL_CONTACT_QUEUES || 1, 1, 3);
const sendQueueLimiter = createLimiter(maxParallelSendQueues);
const contactQueueLimiter = createLimiter(maxParallelContactQueues);
const contactRowLimiter = createLimiter(clampInt(process.env.MAX_PARALLEL_CONTACT_ROWS || 3, 1, 5));
let orphanedJobsRecovered = false;
// id -> scheduledAt for jobs waiting on the clock. Rebuilt from disk on boot so
// the scheduler tick never has to read every job file.
const scheduledJobs = new Map();
const SCHEDULER_TICK_MS = clampInt(process.env.SCHEDULER_TICK_MS || 15000, 1000, 300000);
let schedulerTimer = null;
let schedulerTickRunning = false;

export function registerJobRoutes(app) {
  startScheduler();

  app.use('/api/jobs', async (_req, res, next) => {
    try {
      await ensureStore();
      next();
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/jobs', async (req, res) => {
    const jobs = await listJobs();
    const query = String(req.query.q || '').trim();
    const limit = clampInt(req.query.limit || (query ? 100 : 20), 1, 200);
    const filtered = query ? jobs.filter((job) => jobMatchesSearch(job, query)) : jobs;
    res.json({
      jobs: filtered.slice(0, limit).map(summarizeJob),
      total: filtered.length,
      limit,
      query,
    });
  });

  app.get('/api/jobs/latest', async (_req, res) => {
    const jobs = await listJobs();
    res.json({ job: jobs[0] || null });
  });

  app.get('/api/jobs/quota', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const quota = messageLimitsEnabled ? await messageQuota.usage(req.campaignUserEmail) : null;
      res.json({ quota });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/jobs/:id', async (req, res) => {
    const job = await readJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json({ job });
  });

  app.get('/api/jobs/:id/logs', async (req, res) => {
    const logPath = getJobLogPath(req.params.id);
    const since = Math.max(0, Number(req.query.since || 0));
    try {
      const raw = await fs.readFile(logPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      res.json({ offset: lines.length, lines: lines.slice(since) });
    } catch {
      res.json({ offset: 0, lines: [] });
    }
  });

  app.get('/api/jobs/:id/failed.csv', async (req, res) => {
    const filePath = getJobFailedPath(req.params.id);
    try {
      try {
        await fs.access(filePath);
      } catch {
        const job = await readJob(req.params.id);
        if (job?.failedRecords?.length) {
          await writeFailedCsv(job);
          await fs.access(filePath);
        } else {
          throw new Error('No failed CSV for this job');
        }
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="failed-${req.params.id}.csv"`);
      createReadStream(filePath).pipe(res);
    } catch {
      res.status(404).json({ error: 'No failed CSV for this job' });
    }
  });

  app.post('/api/jobs/:id/stop', async (req, res) => {
    const job = await readJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const active = activeJobs.get(req.params.id);
    if (active) active.stopRequested = true;
    job.stopRequested = true;
    if (job.status === 'scheduled') {
      scheduledJobs.delete(job.id);
      job.status = 'cancelled';
      job.lastError = 'Scheduled job cancelled before it started';
      await logJob(job, job.lastError, 'warn').catch(() => {});
    } else if (!active && ['queued', 'running'].includes(job.status)) {
      job.status = 'interrupted';
      job.lastError = 'Job is not active on this server. It was probably interrupted by a restart or redeploy.';
    } else if (job.status === 'queued') {
      job.status = 'stopped';
    }
    job.updatedAt = new Date().toISOString();
    await writeJob(job);
    res.json({ ok: true, job });
  });

  app.post('/api/jobs/:id/start', async (req, res) => {
    try {
      const job = await readJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (isActiveJob(job)) {
        return res.status(409).json({ error: 'Job is already active' });
      }
      if (!['queued', 'stopped', 'interrupted', 'scheduled', 'missed', 'cancelled'].includes(job.status)) {
        return res.status(409).json({ error: `Job cannot be started from status ${job.status}` });
      }
      if ((job.processed || 0) > 0) {
        return res.status(409).json({ error: 'This job already processed rows. Use requeue remaining instead.' });
      }

      const input = await readJobInput(job.id);
      if (!input?.rows?.length) {
        return res.status(409).json({ error: 'Saved job input is missing. Start a new upload/send job.' });
      }
      if (job.type === 'send') {
        job.operatorEmail = req.campaignUserEmail;
        if (messageLimitsEnabled) {
          checkCampaignSize(input.rows.length);
          await messageQuota.checkDaily(job.operatorEmail, input.rows.length);
        }
      }
      const reason = job.scheduledAt && ['scheduled', 'missed', 'cancelled'].includes(job.status)
        ? `Scheduled job (${job.scheduledAt}) started manually`
        : 'Queued job started manually';
      scheduledJobs.delete(job.id);
      await startStoredJob(job, {
        ...input,
        settings: {
          ...(input.settings || {}),
          ...(req.body?.settings || {}),
        },
      }, reason);
      res.status(202).json({ ok: true, job: await readJob(job.id) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/requeue-remaining', async (req, res) => {
    try {
      const job = await readJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (isActiveJob(job)) {
        return res.status(409).json({ error: 'Job is still active. Stop it first if you really want to requeue.' });
      }
      if (job.status === 'scheduled') {
        return res.status(409).json({ error: 'Job is scheduled and has not started yet. Cancel it or start it now instead.' });
      }
      const input = await readJobInput(job.id);
      if (!input?.rows?.length) {
        return res.status(409).json({
          error: 'This job cannot be resumed because it was created before resumable jobs were enabled. Start the campaign again; duplicate guard will skip already-sent conversations.'
        });
      }
      const startIndex = clampInt(req.body?.fromIndex ?? job.processed ?? 0, 0, input.rows.length);
      const remaining = input.rows.slice(startIndex);
      if (!remaining.length) return res.status(409).json({ error: 'No remaining rows to requeue' });

      const settings = {
        ...(input.settings || {}),
        ...(req.body?.settings || {}),
      };
      const created = await createJob(input.type || job.type, {
        rows: remaining,
        settings,
      }, { email: req.campaignUserEmail, sourceJob: job });
      job.status = ['running', 'queued'].includes(job.status) ? 'interrupted' : job.status;
      job.lastError = `Remaining rows requeued into job ${created.publicJob.id}`;
      job.updatedAt = new Date().toISOString();
      await writeJob(job);
      res.status(202).json({ job: created.publicJob, remaining: remaining.length, fromIndex: startIndex });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/requeue-failed-rows', async (req, res) => {
    try {
      const job = await readJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (job.type !== 'send') return res.status(400).json({ error: 'Only send jobs can requeue failed rows' });
      if (isActiveJob(job)) return res.status(409).json({ error: 'Wait until this job finishes before retrying its failed rows' });
      if (job.failedRequeueJobId) {
        return res.status(409).json({ error: `Failed rows were already requeued in job ${job.failedRequeueJobId}` });
      }
      const input = await readJobInput(job.id);
      if (!input?.rows?.length) {
        return res.status(409).json({ error: 'Saved campaign rows are missing. Download the failed CSV and start a new send job.' });
      }
      const rows = selectFailedSendRows(job, input.rows);
      if (!rows.length) return res.status(409).json({ error: 'No failed send rows to retry. Delivery failures use the message retry button.' });

      const created = await createJob('send', { rows, settings: input.settings || {} }, {
        email: req.campaignUserEmail, sourceJob: job,
      });
      job.failedRequeueJobId = created.publicJob.id;
      job.updatedAt = new Date().toISOString();
      await writeJob(job);
      await logJob(job, `${rows.length} failed send rows requeued in job ${created.publicJob.id}`, 'info');
      res.status(202).json({ job: created.publicJob, count: rows.length });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/check-delivery', async (req, res) => {
    try {
      const job = await readJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (job.type !== 'send') return res.status(400).json({ error: 'Only send jobs can be checked' });
      const config = buildConfig(req.body?.settings || {});
      if (!config.token) return res.status(500).json({ error: MISSING_TOKEN_ERROR });
      const result = await checkJobDelivery(job, config);
      await writeFailedCsv(job);
      await writeJob(job);
      res.json({ ok: true, result, job });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/:id/retry-failed', async (req, res) => {
    try {
      const job = await readJob(req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (job.type !== 'send') return res.status(400).json({ error: 'Only send jobs can retry failed messages' });
      const config = buildConfig(req.body?.settings || {});
      if (!config.token) return res.status(500).json({ error: MISSING_TOKEN_ERROR });
      const result = await retryJobDeliveryFailures(job, config, req.campaignUserEmail);
      await writeFailedCsv(job);
      await writeJob(job);
      res.json({ ok: true, result, job });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/upload', async (req, res) => {
    try {
      const created = await createJob('upload', req.body);
      res.status(202).json({ job: created.publicJob });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post('/api/jobs/send', async (req, res) => {
    try {
      const created = await createJob('send', req.body, { email: req.campaignUserEmail });
      res.status(202).json({ job: created.publicJob });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });
}

async function ensureStore() {
  await fs.mkdir(JOBS_DIR, { recursive: true });
  if (!orphanedJobsRecovered) {
    orphanedJobsRecovered = true;
    await recoverOrphanedJobs();
  }
}

async function recoverOrphanedJobs() {
  const files = await fs.readdir(JOBS_DIR).catch(() => []);
  for (const file of files.filter((item) => item.endsWith('.json') && !item.endsWith('-input.json'))) {
    const job = await readJob(path.basename(file, '.json'));
    if (job?.status === 'scheduled') {
      scheduledJobs.set(job.id, job.scheduledAt);
      continue;
    }
    if (!job || !['queued', 'running'].includes(job.status) || activeJobs.has(job.id)) continue;

    if (job.status === 'queued') {
      await restoreQueuedJob(job);
      continue;
    }

    job.status = 'interrupted';
    job.lastError = 'Server restarted or redeployed while this job was active. Requeue remaining rows or start the campaign again.';
    job.finishedAt = job.finishedAt || new Date().toISOString();
    job.updatedAt = new Date().toISOString();
    await writeJob(job);
    await logJob(job, job.lastError, 'warn').catch(() => {});
  }
}

async function restoreQueuedJob(job) {
  const input = await readJobInput(job.id);
  if (!input?.rows?.length) {
    job.status = 'interrupted';
    job.lastError = 'Queued job cannot be restored because its saved input is missing.';
    job.updatedAt = new Date().toISOString();
    await writeJob(job);
    await logJob(job, job.lastError, 'warn').catch(() => {});
    return;
  }

  await startStoredJob(job, input, 'Queued job restored after server restart');
}

async function startStoredJob(job, input, reason) {
  if (job.type === 'send' && messageLimitsEnabled) {
    try {
      checkCampaignSize(input.rows.length);
      if (!job.operatorEmail) {
        throw new MessageQuotaError('الإرسال القديم محتاج مستخدم محدد. شغّل الكامبين يدويًا من حسابك.', 409);
      }
    } catch (err) {
      if (!(err instanceof MessageQuotaError)) throw err;
      job.status = 'interrupted';
      job.lastError = err.message;
      job.updatedAt = new Date().toISOString();
      await writeJob(job);
      await logJob(job, err.message, 'warn');
      return;
    }
  }
  const settings = normalizeSettings(input.settings || job.settings || {});
  const config = buildConfig(input.settings || job.settings || {});
  if (!config.token) {
    job.status = 'interrupted';
    job.lastError = `Queued job cannot start: ${MISSING_TOKEN_ERROR}`;
    job.updatedAt = new Date().toISOString();
    await writeJob(job);
    await logJob(job, job.lastError, 'warn').catch(() => {});
    return;
  }

  const queueInfo = getQueueInfo(input.type || job.type, settings, config);
  job.queueKey = job.queueKey || queueInfo.key;
  job.queueLabel = job.queueLabel || queueInfo.label;
  job.status = 'queued';
  job.stopRequested = false;
  job.lastError = '';
  job.updatedAt = new Date().toISOString();
  await writeJob(job);

  activeJobs.set(job.id, {
    config,
    rows: input.rows,
    settings,
    stopRequested: false,
    queueKey: job.queueKey,
    queueGroup: queueInfo.group,
  });
  enqueueJob(job.id, job.queueKey, queueInfo.group);
  await logJob(job, reason || 'Queued job started', 'warn').catch(() => {});
}

async function createJob(type, body = {}, { email, sourceJob } = {}) {
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) {
    const err = new Error('rows are required');
    err.status = 400;
    throw err;
  }

  const config = buildConfig(body.settings || {});
  if (!config.token) {
    const err = new Error(MISSING_TOKEN_ERROR);
    err.status = 500;
    throw err;
  }
  const settings = normalizeSettings(body.settings || {});
  const queueInfo = getQueueInfo(type, settings, config);
  const scheduledAt = parseScheduledAt(body.scheduledAt);
  if (scheduledAt && type !== 'send') {
    const err = new Error('Only send jobs can be scheduled');
    err.status = 400;
    throw err;
  }
  if (type === 'send' && messageLimitsEnabled) {
    checkCampaignSize(rows.length);
    if (!email) throw new MessageQuotaError('سجّل الدخول عشان تبدأ الإرسال.', 409);
    if (!scheduledAt) await messageQuota.checkDaily(email, rows.length);
  }

  const job = {
    id: randomUUID(),
    type,
    status: scheduledAt ? 'scheduled' : 'queued',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    total: rows.length,
    processed: 0,
    counters: {
      new: 0,
      updated: 0,
      failed: 0,
      sent: 0,
      skipped: 0,
      errors: 0,
    },
    queueKey: queueInfo.key,
    queueLabel: queueInfo.label,
    ...(scheduledAt ? { scheduledAt } : {}),
    ...(type === 'send' ? {
      operatorEmail: email,
      ...(sourceJob ? {
        campaignQuotaId: sourceJob.campaignQuotaId || sourceJob.id,
        campaignQuotaBase: legacyCampaignSendCount(sourceJob),
      } : {}),
    } : {}),
    operatorName: settings.operatorName,
    settings: sanitizeSettings(body.settings || {}),
    stopRequested: false,
    lastError: '',
    sentTrack: [],
    failedRecords: [],
  };

  await writeJob(job);
  await writeJobInput(job.id, type, rows, body.settings || {});
  await clearJobFiles(job.id);
  await logJob(
    job,
    scheduledAt
      ? `Job scheduled: ${type} (${rows.length} rows) — ${queueInfo.label} — runs at ${scheduledAt}`
      : `Job queued: ${type} (${rows.length} rows) — ${queueInfo.label}`,
    'info'
  );
  if (settings.operatorName) await logJob(job, `Operator: ${settings.operatorName}`, 'info');

  const runtime = { config, rows, settings, stopRequested: false, queueKey: queueInfo.key, queueGroup: queueInfo.group };
  if (scheduledAt) {
    try {
      await preflightSendJob(job, runtime);
    } catch (err) {
      await discardJob(job.id);
      err.status = err.status || 400;
      err.message = `Schedule rejected by preflight: ${err.message}`;
      throw err;
    }
    await logJob(job, 'Preflight passed. Template, mappings and routing are re-checked when the job starts.', 'ok');
    scheduledJobs.set(job.id, scheduledAt);
    return { publicJob: job };
  }

  activeJobs.set(job.id, runtime);
  enqueueJob(job.id, queueInfo.key, queueInfo.group);

  return { publicJob: job };
}

async function runJob(jobId) {
  const runtime = activeJobs.get(jobId);
  const job = await readJob(jobId);
  if (!runtime || !job || job.stopRequested) return;

  job.status = 'running';
  job.startedAt = new Date().toISOString();
  job.updatedAt = job.startedAt;
  await writeJob(job);
  await logJob(job, `Job started in ${job.queueLabel || runtime.queueKey || 'default queue'}; send queues=${maxParallelSendQueues}; contact queues=${maxParallelContactQueues}`, 'info');

  try {
    if (job.type === 'upload') await runUploadJob(job, runtime);
    else if (job.type === 'send') await runSendJob(job, runtime);
    else throw new Error(`Unknown job type: ${job.type}`);

    if (runtime.stopRequested || job.stopRequested) {
      job.status = 'stopped';
      await logJob(job, 'Job stopped by user', 'warn');
    } else if (job.counters.failed || job.counters.errors) {
      job.status = 'completed_with_errors';
      await logJob(job, 'Job completed with errors', 'warn');
    } else {
      job.status = 'completed';
      await logJob(job, 'Job completed successfully', 'ok');
    }
  } catch (err) {
    job.status = err instanceof MessageQuotaError ? 'stopped' : 'failed';
    job.lastError = err.message;
    if (err instanceof MessageQuotaError) await logJob(job, err.message, 'warn');
    else await logJob(job, `Job failed: ${err.message}`, 'error');
  } finally {
    job.finishedAt = new Date().toISOString();
    job.updatedAt = job.finishedAt;
    await writeFailedCsv(job);
    await writeJob(job);
    activeJobs.delete(jobId);
  }
}

async function runUploadJob(job, runtime) {
  const { rows, settings } = runtime;
  const labelName = settings.labelName;
  const attrCol = settings.attrCol;
  const batchSize = Math.max(1, Math.min(Number(settings.uploadBatchSize || 10), 50));
  const batchDelay = Math.max(0, Number(settings.uploadBatchDelayMs ?? 500));

  if (!labelName) throw new Error('Label name is required');
  if (attrCol) ensureColumnExists(rows, attrCol, 'Custom attribute column');

  await logJob(job, `Upload started: ${rows.length} contacts, batch=${batchSize}, delay=${batchDelay}ms`, 'info');
  await ensureLabel(job, runtime.config, labelName);

  for (let i = 0; i < rows.length; i += batchSize) {
    if (runtime.stopRequested || job.stopRequested) break;
    const batch = rows.slice(i, i + batchSize);
    const batchNo = Math.floor(i / batchSize) + 1;
    const totalBatches = Math.ceil(rows.length / batchSize);
    await logJob(job, `Batch ${batchNo}/${totalBatches}: ${batch.length} contacts`, 'info');

    const results = await Promise.allSettled(batch.map((row) => contactRowLimiter(() => processContact(job, runtime, row))));
    for (const [index, result] of results.entries()) {
      const row = batch[index] || {};
      const name = row.name || row.phone_number || `row ${i + index + 1}`;
      job.processed++;
      if (result.status === 'fulfilled') {
        incrementUploadCounter(job, result.value.status);
      } else {
        const message = result.reason?.message || 'Unknown upload error';
        const code = extractHttpStatusCode(message) || extractWhatsAppErrorCode(message);
        job.counters.failed++;
        recordFailure(job, row, code, message, false);
        await logJob(job, `Upload failed: ${name} — ${message}`, 'error');
      }
    }
    job.updatedAt = new Date().toISOString();
    await writeJob(job);
    if (i + batchSize < rows.length && batchDelay) await sleep(batchDelay);
  }
}

async function runSendJob(job, runtime) {
  const { rows, settings } = runtime;
  if (messageLimitsEnabled) await messageQuota.checkDaily(job.operatorEmail);
  const labelName = settings.labelName;
  const templateName = settings.templateName;
  const rate = Math.max(1, Math.min(Number(settings.sendRateLimit || 60), 100));
  const sendDelay = Math.ceil(60000 / rate);
  const campaignKey = `api_sent_${safeKey(labelName)}_${safeKey(templateName)}`;

  const templateDefinition = await preflightSendJob(job, runtime);
  runtime.templateDefinition = templateDefinition;
  await ensureLabel(job, runtime.config, labelName);
  await logJob(
    job,
    `Template preflight passed: ${templateDefinition.name}/${templateDefinition.language}; body params=${templateDefinition.bodyVariables.length}`,
    'ok'
  );

  await logJob(job, `Send started: ${rows.length} contacts, rate=${rate}/min, delay=${sendDelay}ms`, 'info');
  await logJob(job, `Duplicate key: ${campaignKey}`, 'info');

  for (let i = 0; i < rows.length; i++) {
    if (runtime.stopRequested || job.stopRequested) break;
    if (messageLimitsEnabled) await messageQuota.checkDaily(job.operatorEmail);
    const row = rows[i];
    const name = row.name || row.phone_number || `row ${i + 1}`;
    if (settings.optInWorkflowId === CMRP_WORKFLOW_ID && !await isCmrpWebinarOptedIn(row.phone_number)) {
      job.processed++;
      job.counters.skipped++;
      job.updatedAt = new Date().toISOString();
      await writeJob(job);
      continue;
    }
    await logJob(job, `Sending ${i + 1}/${rows.length}: ${name}`, 'info');
    try {
      const result = await sendTemplateForRowWithRetry(job, runtime, row, campaignKey, i);
      job.processed++;
      if (result.status === 'sent') {
        job.counters.sent++;
        if (result.convId) job.sentTrack.push({ row, convId: result.convId, msgId: result.msgId });
      } else if (result.status === 'skipped') {
        job.counters.skipped++;
      } else {
        job.counters.errors++;
      }
    } catch (err) {
      if (err instanceof MessageQuotaError) throw err;
      const code = extractWhatsAppErrorCode(err.message);
      job.processed++;
      job.counters.errors++;
      recordFailure(job, row, code, err.message, false, { kind: 'send', rowIndex: i });
      await logJob(job, `${name} failed: ${err.message}`, 'error');
    }
    job.updatedAt = new Date().toISOString();
    await writeJob(job);
    if (i + 1 < rows.length && sendDelay) await sleep(sendDelay);
  }
}

// Read-only checks shared by scheduling and the real run, so a broken template
// or routing rule is rejected when the operator schedules, not at send time.
async function preflightSendJob(job, runtime) {
  const { rows, settings } = runtime;
  if (!settings.labelName) throw new Error('Label name is required');
  if (!settings.inboxId) throw new Error('WhatsApp inbox is required');
  if (!settings.templateName) throw new Error('Template name is required');
  if (settings.optInWorkflowId && settings.optInWorkflowId !== CMRP_WORKFLOW_ID) {
    throw new Error(`Unknown opt-in workflow: ${settings.optInWorkflowId}`);
  }
  const templateDefinition = await loadTemplateDefinition(job, runtime);
  assertTemplateMappings(rows, settings, templateDefinition.bodyVariables);
  assertReplyAssignmentSettings(settings);
  await assertReplyAssignmentTargetsExist(job, runtime);
  if (settings.attrCol) ensureColumnExists(rows, settings.attrCol, 'Custom attribute column');
  return templateDefinition;
}

function startScheduler() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    runSchedulerTick().catch((err) => console.error('[jobs] scheduler error:', err));
  }, SCHEDULER_TICK_MS);
  schedulerTimer.unref?.();
  runSchedulerTick().catch((err) => console.error('[jobs] scheduler error:', err));
}

export async function runSchedulerTick(now = Date.now()) {
  if (schedulerTickRunning) return;
  schedulerTickRunning = true;
  try {
    await ensureStore();
    const maxLateMs = getScheduledJobMaxLateMs();
    for (const [jobId, scheduledAt] of [...scheduledJobs]) {
      const decision = classifyScheduledJob(scheduledAt, now, maxLateMs);
      if (decision === 'wait') continue;
      scheduledJobs.delete(jobId);

      // Re-read: the job may have been cancelled or started manually since it was indexed.
      const job = await readJob(jobId);
      if (!job || job.status !== 'scheduled') continue;

      if (decision === 'missed') {
        job.status = 'missed';
        job.lastError = `Scheduled time ${job.scheduledAt} passed while the server was offline; not sent automatically. Start it manually if it is still wanted.`;
        job.updatedAt = new Date().toISOString();
        await writeJob(job);
        await logJob(job, job.lastError, 'warn').catch(() => {});
        continue;
      }

      const input = await readJobInput(job.id);
      if (!input?.rows?.length) {
        job.status = 'interrupted';
        job.lastError = 'Scheduled job cannot start because its saved input is missing.';
        job.updatedAt = new Date().toISOString();
        await writeJob(job);
        await logJob(job, job.lastError, 'warn').catch(() => {});
        continue;
      }
      await startStoredJob(job, input, `Scheduled time reached (${job.scheduledAt}); job queued`);
    }
  } finally {
    schedulerTickRunning = false;
  }
}

function buildConfig(settings) {
  const accountId = String(settings.accountId || process.env.CHATWOOT_ACCOUNT_ID || '2').trim();
  if (!/^\d+$/.test(accountId)) {
    const err = new Error('Chatwoot Account ID must be numeric');
    err.status = 400;
    throw err;
  }
  return {
    baseUrl: String(process.env.CHATWOOT_URL || 'https://chat.engosoft.com').replace(/\/$/, ''),
    accountId,
    // التوكن من الـ environment بس — الواجهة مابقتش تبعت توكن خالص
    token: String(process.env.CHATWOOT_API_TOKEN || '').trim(),
  };
}

function normalizeSettings(settings) {
  return {
    labelName: normalizeLabelTitle(settings.labelName || ''),
    originalLabelName: String(settings.labelName || '').trim(),
    attrCol: String(settings.attrCol || '').trim(),
    createNew: settings.createNew !== false,
    forceUpdate: Boolean(settings.forceUpdate),
    uploadBatchSize: Number(settings.uploadBatchSize || 10),
    uploadBatchDelayMs: Number(settings.uploadBatchDelayMs ?? 500),
    inboxId: String(settings.inboxId || '').trim(),
    templateName: String(settings.templateName || '').trim(),
    templateLang: String(settings.templateLang || 'ar').trim(),
    templateCategory: String(settings.templateCategory || 'MARKETING').trim(),
    bodyParams: String(settings.bodyParams || ''),
    messageContent: String(settings.messageContent || ''),
    normalizeVars: settings.normalizeVars !== false,
    headerMediaUrl: String(settings.headerMediaUrl || '').trim(),
    headerMediaType: String(settings.headerMediaType || '').trim(),
    sourceMode: String(settings.sourceMode || 'phone'),
    sourceColumn: String(settings.sourceColumn || '').trim(),
    postSendConversationStatus: normalizeConversationStatus(settings.postSendConversationStatus),
    duplicateGuard: settings.duplicateGuard !== false,
    sendRateLimit: Number(settings.sendRateLimit || 60),
    autoAssign: Boolean(settings.autoAssign),
    assignmentMode: String(settings.assignmentMode || 'by_csv'),
    assignmentTargetType: String(settings.assignmentTargetType || '').trim().toLowerCase() === 'team'
      ? 'team'
      : 'agent',
    assignmentValueColumn: String(settings.assignmentValueColumn || settings.attrCol || '').trim(),
    fixedTargetId: String(settings.fixedTargetId || '').trim(),
    fixedTargetName: String(settings.fixedTargetName || '').trim().slice(0, 120),
    assignmentMap: settings.assignmentMap && typeof settings.assignmentMap === 'object' ? settings.assignmentMap : {},
    replyRoutingRules: normalizeReplyRoutingRules(settings.replyRoutingRules),
    operatorName: String(settings.operatorName || '').trim().slice(0, 80),
    optInWorkflowId: String(settings.optInWorkflowId || '').trim(),
  };
}

function normalizeConversationStatus(value) {
  const status = String(value || 'open').trim().toLowerCase();
  return ['open', 'pending', 'resolved'].includes(status) ? status : 'open';
}

function sanitizeSettings(settings) {
  const sanitized = normalizeSettings(settings);
  sanitized.chatwootUrl = String(process.env.CHATWOOT_URL || '').replace(/\/$/, '');
  sanitized.accountId = String(settings.accountId || process.env.CHATWOOT_ACCOUNT_ID || '2');
  sanitized.apiToken = process.env.CHATWOOT_API_TOKEN ? '***from-env***' : '';
  return sanitized;
}

async function cwFetch(job, config, pathName, method = 'GET', body, retries = 3, beforeAttempt) {
  const url = `${config.baseUrl}${pathName}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await beforeAttempt?.();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          api_access_token: config.token,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        ...(beforeAttempt ? { redirect: 'error' } : {}),
      });
      clearTimeout(timer);
      const text = await res.text();
      const data = text ? tryJson(text) : {};
      if (TRANSIENT_STATUS.has(res.status) && attempt < retries) {
        const serverWait = res.status === 429 ? retryAfterMs(res.headers.get('Retry-After')) : null;
        if (serverWait !== null && serverWait > 60000) {
          await logJob(job, `HTTP 429 on ${method} ${pathName}; Retry-After exceeds 60s, stopping retries`, 'warn');
          return { ok: false, status: res.status, data };
        }
        const wait = Math.max(retryDelay(attempt, res.status), serverWait || 0);
        await logJob(job, `HTTP ${res.status} on ${method} ${pathName}; retry in ${wait}ms`, 'warn');
        await sleep(wait);
        continue;
      }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      clearTimeout(timer);
      if (attempt < retries) {
        const wait = retryDelay(attempt, 0);
        await logJob(job, `Network error on ${method} ${pathName}: ${err.message}; retry in ${wait}ms`, 'warn');
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
}

function legacyCampaignSendCount(job) {
  return job.campaignQuotaBase ?? (job.operatorEmail ? 0 : Number(job.counters?.sent) || 0);
}

function sendCampaignMessage(job, config, pathName, body, retries, email = job.operatorEmail) {
  const beforeAttempt = messageLimitsEnabled
    ? () => messageQuota.reserve(email, job.campaignQuotaId || job.id, legacyCampaignSendCount(job))
    : undefined;
  return cwFetch(job, config, pathName, 'POST', body, retries, beforeAttempt);
}

function tryJson(text) {
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function retryDelay(attempt, status) {
  const base = status === 429 ? 2500 : 1500;
  const jitter = Math.floor(Math.random() * 600);
  return base * (attempt + 1) + jitter;
}

function retryAfterMs(value, now = Date.now()) {
  if (value == null || !String(value).trim()) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

async function ensureLabel(job, config, label) {
  if (!label) throw new Error('Label name is empty after sanitizing');
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/labels`, 'GET');
  if (!r.ok) {
    // Never hide this behind the create call: a failing read means the token
    // itself is the problem, not the label.
    if (r.status === 401 || r.status === 403) {
      throw new Error(`CHATWOOT_API_TOKEN cannot read labels on account #${config.accountId} (HTTP ${r.status}). Check that the token is valid and that its user is a member of this account.`);
    }
    throw new Error(`Failed to read labels on account #${config.accountId}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  }
  const labels = r.data.payload || [];
  if (labels.find((item) => item.title === label)) {
    await logJob(job, `Label exists: ${label}`, 'info');
    return true;
  }
  const cr = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/labels`, 'POST', {
    title: label,
    color: '#1f93ff',
    show_on_sidebar: true,
  });
  if (cr.ok) {
    await logJob(job, `Label created: ${label}`, 'ok');
    return true;
  }
  const msg = String(cr.data?.message || '').toLowerCase();
  if (cr.status === 422 && msg.includes('title has already been taken')) {
    await logJob(job, `Label already exists: ${label}`, 'info');
    return true;
  }
  if (cr.status === 401 || cr.status === 403) {
    // Chatwoot's LabelPolicy allows every member to list labels but only
    // administrators to create them.
    throw new Error(`Cannot create label "${label}": CHATWOOT_API_TOKEN reads account #${config.accountId} fine but is not an Administrator there, and Chatwoot only lets administrators create labels. Use an admin token, or create the label manually in Chatwoot first.`);
  }
  throw new Error(`Failed to create label ${label}: HTTP ${cr.status} ${JSON.stringify(cr.data)}`);
}

async function processContact(job, runtime, row) {
  const result = await upsertContact(job, runtime, row, runtime.settings.attrCol);
  if (!result) throw new Error(`${row.name || row.phone_number} was not found/created`);
  const labeled = await assignLabel(job, runtime.config, result.id, runtime.settings.labelName, row.name || row.phone_number, result.isNew, result.existingLabels);
  if (!labeled) throw new Error(`${row.name || row.phone_number} label assignment failed`);
  await logJob(job, `${result.isNew ? 'Created' : 'Updated'} contact: ${row.name || row.phone_number} (#${result.id})`, result.isNew ? 'ok' : 'info');
  return { status: result.isNew ? 'new' : 'updated', id: result.id };
}

async function upsertContact(job, runtime, row, attrKey, { resolveInboxSource = false } = {}) {
  const { config, settings } = runtime;
  if (hasUnsafePhoneFormat(row.phone_number)) throw new Error(`Unsafe phone format: ${row.phone_number}`);
  const phone = normalizePhoneForChatwoot(row.phone_number);
  if (!phone) throw new Error('phone_number is required');
  const name = row.name || phone;
  const attrVal = attrKey ? row[attrKey] : null;
  const hasAttr = Boolean(attrKey && attrVal);
  const sourceId = resolveInboxSource ? validatedSourceId(row, settings) : '';
  let contact = await findContactByPhone(job, config, phone, settings.inboxId, sourceId);
  if (resolveInboxSource) {
    contact = await resolveContactForInbox(job, config, contact, phone, settings.inboxId, sourceId);
  }

  if (contact) {
    if (hasAttr) {
      const currentVal = contact.custom_attributes?.[attrKey];
      if (currentVal !== attrVal || settings.forceUpdate) {
        await applyCustomAttr(job, config, contact.id, attrKey, attrVal, name, contact.custom_attributes);
      }
    }
    return { id: contact.id, isNew: false, existingLabels: contact.labels || [] };
  }

  if (!settings.createNew) return null;
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts`, 'POST', { name, phone_number: phone });
  if (r.ok) {
    const id = extractId(r.data);
    if (!id) throw new Error(`Contact created but id was not found: ${JSON.stringify(r.data)}`);
    if (hasAttr) await applyCustomAttr(job, config, id, attrKey, attrVal, name);
    return { id, isNew: true, existingLabels: [] };
  }

  if (r.status === 422) {
    const existingId = extractId(r.data);
    if (existingId) {
      let existing = await getContactDetails(job, config, existingId);
      if (resolveInboxSource) {
        existing = await resolveContactForInbox(job, config, existing, phone, settings.inboxId, sourceId);
      }
      const chosenId = existing?.id || existingId;
      if (hasAttr) await applyCustomAttr(job, config, chosenId, attrKey, attrVal, name, existing?.custom_attributes);
      return { id: chosenId, isNew: false, existingLabels: existing?.labels || [] };
    }
    let fallback = await findContactByPhone(job, config, phone, settings.inboxId, sourceId);
    if (resolveInboxSource) {
      fallback = await resolveContactForInbox(job, config, fallback, phone, settings.inboxId, sourceId);
    }
    if (fallback) {
      if (hasAttr) await applyCustomAttr(job, config, fallback.id, attrKey, attrVal, name, fallback.custom_attributes);
      return { id: fallback.id, isNew: false, existingLabels: fallback.labels || [] };
    }
  }

  throw new Error(`Failed to create contact ${name}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
}

async function findContactByPhone(job, config, phone, inboxId = '', sourceId = '') {
  const norm = normPhone(phone);
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/search?q=${encodeURIComponent(norm)}&page=1`, 'GET');
  if (!r.ok) throw new Error(`Contact search failed for ${phone}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  const contacts = r.data.payload || [];
  const matches = contacts.filter((contact) => normPhone(contact.phone_number) === norm);
  return matches.find((item) => getInboxSourceId(item, inboxId, sourceId)) || matches[0] || null;
}

async function resolveContactForInbox(job, config, contact, phone, inboxId, sourceId) {
  if (getInboxSourceId(contact, inboxId, sourceId)) return contact;

  const pathName = `/api/v1/accounts/${config.accountId}/contact_inboxes/filter`;
  const r = await cwFetch(job, config, pathName, 'POST', {
    inbox_id: Number(inboxId),
    source_id: sourceId,
  });
  if (r.ok) {
    const linked = r.data?.payload || r.data;
    if (!linked?.id || normPhone(linked.phone_number) !== normPhone(phone)) {
      throw new Error(`WhatsApp source_id ${sourceId} on Inbox #${inboxId} belongs to a contact with a different phone. Review the contact in Chatwoot before sending.`);
    }
    if (contact && String(contact.id) !== String(linked.id)) {
      await logJob(job, `Using contact #${linked.id} already linked to Inbox #${inboxId} instead of duplicate contact #${contact.id}`, 'warn');
    }
    return linked;
  }
  if (r.status !== 404) {
    throw new Error(`Could not verify WhatsApp source_id ${sourceId} on Inbox #${inboxId}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  }
  const otherSourceId = getInboxSourceId(contact, inboxId);
  if (otherSourceId) {
    throw new Error(`Contact #${contact.id} is linked to Inbox #${inboxId} with a different WhatsApp source_id. Review the contact in Chatwoot before sending.`);
  }
  return contact;
}

async function applyCustomAttr(job, config, contactId, attrKey, attrVal, name, existing = null) {
  const merged = { ...(existing || {}), [attrKey]: attrVal };
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/${contactId}`, 'PATCH', { custom_attributes: merged });
  if (!r.ok) throw new Error(`Custom attribute failed for ${name}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  return true;
}

async function assignLabel(job, config, contactId, label, name, isNew = false, existingLabels = null) {
  let existing = existingLabels || [];
  if (!isNew && existingLabels === null) {
    const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/${contactId}/labels`, 'GET');
    if (r.ok && Array.isArray(r.data.payload)) existing = r.data.payload;
  }
  if (existing.includes(label)) return true;
  const updated = [...existing, label];
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/${contactId}/labels`, 'POST', { labels: updated });
  if (!r.ok) throw new Error(`Label assignment failed for ${name}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  return true;
}

async function sendTemplateForRowWithRetry(job, runtime, row, campaignKey, rowIndex) {
  try {
    return await sendTemplateForRow(job, runtime, row, campaignKey);
  } catch (err) {
    if (err instanceof MessageQuotaError) throw err;
    const code = extractWhatsAppErrorCode(err.message);
    if (PERMANENT_WA_ERRORS.has(code)) {
      recordFailure(job, row, code, err.message, false, { kind: 'send', rowIndex });
      await logJob(job, `Permanent WhatsApp error ${code}: ${row.name || row.phone_number}`, 'error');
      return { status: 'error' };
    }
    if (!RETRYABLE_WA_ERRORS.has(code)) {
      recordFailure(job, row, code, err.message, false, { kind: 'send', rowIndex });
      return { status: 'error' };
    }
    await logJob(job, `Retryable WhatsApp error ${code}; waiting 10s`, 'warn');
    await sleep(10000);
    try {
      return await sendTemplateForRow(job, runtime, row, campaignKey);
    } catch (retryErr) {
      if (retryErr instanceof MessageQuotaError) throw retryErr;
      const retryCode = extractWhatsAppErrorCode(retryErr.message) || code;
      recordFailure(job, row, retryCode, retryErr.message, true, { kind: 'send', rowIndex });
      return { status: 'error' };
    }
  }
}

export async function sendTemplateForRow(job, runtime, row, campaignKey) {
  const { config, settings } = runtime;
  const result = await upsertContact(job, runtime, row, settings.attrCol, { resolveInboxSource: true });
  if (!result) throw new Error('Contact was not found/created');
  await assignLabel(job, config, result.id, settings.labelName, row.name || row.phone_number, result.isNew, result.existingLabels);

  const contactLabels = [...new Set([...(result.existingLabels || []), settings.labelName].filter(Boolean))];
  const replyAssignment = buildReplyAssignment(settings, campaignKey, result.id, row, contactLabels);

  const markerTtlSeconds = getCampaignMarkerTtlSeconds(settings.campaignMarkerTtlSeconds);
  const pendingMarkerTtlSeconds = getCampaignPendingMarkerTtlSeconds(settings.campaignPendingMarkerTtlSeconds);
  const marker = {
    campaignKey,
    labelName: settings.labelName,
    templateName: settings.templateName,
    ttlSeconds: markerTtlSeconds,
    pendingTtlSeconds: pendingMarkerTtlSeconds,
    replyAssignment
  };
  const conv = await ensureCampaignConversation(job, runtime, result.id, row, marker);
  const details = await getConversationDetails(job, config, conv.id);
  const attrs = details?.custom_attributes || conv.custom_attributes || {};

  if (settings.duplicateGuard && attrs[campaignKey]) {
    await logJob(job, `Skipped duplicate campaign on conversation #${conv.id}`, 'warn');
    await assignConversation(job, runtime, conv.id, row);
    return { status: 'skipped', convId: conv.id };
  }

  await assignConversationLabel(job, config, conv.id, settings.labelName, details?.labels);

  // Opening a pending/resolved conversation can trigger Chatwoot's inbox-level
  // auto assignment. Apply the requested status first, then explicitly clear
  // any resulting assignment before the campaign marker and message are sent.
  if (isDeferredReplyAssignment(settings)) {
    await applyPostSendConversationStatus(job, runtime, conv.id, details?.status || conv.status);
  }

  const pending = await updateCampaignMarkerSafely(job, config, conv.id, {
    ...marker,
    status: 'pending',
  });
  // Campaign-owned state from just before this send, so a failed send can
  // restore an older campaign's active window and reply route.
  const previousCampaignAttrs = pickCampaignOwnedAttributes(pending.before);

  const payload = buildTemplatePayload(row, settings, runtime.templateDefinition);
  let r;
  let previousAssignment = null;
  try {
    if (isDeferredReplyAssignment(settings)) {
      const currentDetails = await getConversationDetails(job, config, conv.id);
      previousAssignment = await clearConversationAssignment(job, config, conv.id, currentDetails || details);
    }

    r = await sendCampaignMessage(job, config, `/api/v1/accounts/${config.accountId}/conversations/${conv.id}/messages`, payload, 3);
    if (!r.ok) throw new Error(`Template send failed: HTTP ${r.status} ${JSON.stringify(r.data)}`);

    const externalError = r.data?.content_attributes?.external_error || r.data?.external_error || r.data?.message_status_error;
    if (r.data?.status === 'failed' || externalError) {
      throw new Error(`Delivery failed: ${JSON.stringify(externalError || r.data)}`);
    }
  } catch (error) {
    try {
      await updateCampaignMarkerSafely(job, config, conv.id, {
        ...marker,
        previousAttrs: previousCampaignAttrs,
        status: 'failed',
        error: error.message
      });
    } catch (markerError) {
      await logJob(job, `Campaign failure marker could not be saved for conversation #${conv.id}: ${markerError.message}`, 'warn');
    }
    if (previousAssignment?.changed) {
      await restoreConversationAssignment(job, config, conv.id, previousAssignment).catch(async (restoreError) => {
        await logJob(job, `Previous assignment could not be restored for conversation #${conv.id}: ${restoreError.message}`, 'warn');
      });
    }
    throw error;
  }

  try {
    await updateCampaignMarkerSafely(job, config, conv.id, {
      ...marker,
      status: 'sent',
    });
  } catch (error) {
    // The verified pending marker is already active, so the reply remains
    // protected even if the final "sent" update fails.
    await logJob(job, `Template sent but final campaign marker failed for conversation #${conv.id}: ${error.message}`, 'warn');
  }
  await assignConversation(job, runtime, conv.id, row);
  if (!isDeferredReplyAssignment(settings)) {
    await applyPostSendConversationStatus(job, runtime, conv.id, details?.status || conv.status);
  }
  await logJob(job, `Template sent and recorded in conversation #${conv.id}`, 'ok');
  return { status: 'sent', convId: conv.id, msgId: r.data?.id };
}

async function ensureCampaignConversation(job, runtime, contactId, row, marker) {
  const { config, settings } = runtime;
  const convs = await getContactConversations(job, config, contactId);
  const sameInbox = convs
    .filter((conv) => String(getConversationInboxId(conv)) === String(settings.inboxId))
    .sort((a, b) => conversationSortTime(b) - conversationSortTime(a));
  if (sameInbox[0]) return sameInbox[0];

  const sourceId = await ensureContactInbox(job, runtime, contactId, row);
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations`, 'POST', {
    source_id: sourceId,
    inbox_id: Number(settings.inboxId),
    contact_id: contactId,
    status: 'open',
    // A brand-new conversation has no other attributes yet, so the owned
    // pending marker is the whole hash.
    custom_attributes: buildCampaignMarkerChanges({
      ...marker,
      status: 'pending'
    }).set,
  });
  if (!r.ok) throw new Error(`Conversation create failed: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  const conv = r.data.payload || r.data;
  await logJob(job, `Created conversation #${conv.id}`, 'ok');
  return conv;
}

async function ensureContactInbox(job, runtime, contactId, row) {
  const { config, settings } = runtime;
  const sourceId = validatedSourceId(row, settings);
  let details = await getContactDetails(job, config, contactId);
  if (getInboxSourceId(details, settings.inboxId, sourceId)) return sourceId;

  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/${contactId}/contact_inboxes`, 'POST', {
    inbox_id: Number(settings.inboxId),
    source_id: sourceId,
  });
  if (r.ok) return sourceId;
  if (r.status === 422) {
    details = await getContactDetails(job, config, contactId);
    if (getInboxSourceId(details, settings.inboxId, sourceId)) return sourceId;
  }
  throw new Error(`contact_inbox create failed: HTTP ${r.status} ${JSON.stringify(r.data)}`);
}

async function getContactDetails(job, config, contactId) {
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/${contactId}`, 'GET');
  return r.ok ? (r.data.payload || r.data) : null;
}

async function getContactConversations(job, config, contactId) {
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/contacts/${contactId}/conversations`, 'GET');
  return r.ok ? (r.data.payload || []) : [];
}

async function getConversationDetails(job, config, conversationId) {
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations/${conversationId}`, 'GET');
  return r.ok ? (r.data.payload || r.data) : null;
}

async function assignConversationLabel(job, config, conversationId, label, knownLabels = null) {
  let existing = normalizeLabelList(knownLabels);
  if (!Array.isArray(knownLabels)) {
    const current = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/labels`, 'GET');
    if (!current.ok) {
      throw new Error(`Conversation labels could not be loaded for #${conversationId}: HTTP ${current.status} ${JSON.stringify(current.data)}`);
    }
    existing = normalizeLabelList(current.data?.payload);
  }
  if (existing.includes(label)) return true;

  const updated = [...new Set([...existing, label])];
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/labels`, 'POST', {
    labels: updated,
  });
  if (!r.ok) {
    throw new Error(`Conversation label failed for #${conversationId}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  }
  await logJob(job, `Campaign label added to conversation #${conversationId}: ${label}`, 'info');
  return true;
}

async function clearConversationAssignment(job, config, conversationId, conversation) {
  const previous = extractConversationAssignment(conversation);
  previous.changed = Boolean(previous.assigneeId || previous.teamId);
  if (!previous.changed) return previous;

  try {
    if (previous.assigneeId) {
      const agentResult = await cwFetch(
        job,
        config,
        `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/assignments`,
        'POST',
        { assignee_id: 0 }
      );
      if (!agentResult.ok) throw new Error(`agent unassign HTTP ${agentResult.status} ${JSON.stringify(agentResult.data)}`);
    }
    if (previous.teamId) {
      const teamResult = await cwFetch(
        job,
        config,
        `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/assignments`,
        'POST',
        { team_id: 0 }
      );
      if (!teamResult.ok) throw new Error(`team unassign HTTP ${teamResult.status} ${JSON.stringify(teamResult.data)}`);
    }
  } catch (error) {
    await restoreConversationAssignment(job, config, conversationId, previous).catch(() => {});
    throw new Error(`Conversation #${conversationId} could not be left unassigned before send: ${error.message}`);
  }

  await logJob(job, `Conversation #${conversationId} left unassigned until the customer replies`, 'info');
  return previous;
}

async function restoreConversationAssignment(job, config, conversationId, previous) {
  if (previous.teamId) {
    const teamResult = await cwFetch(
      job,
      config,
      `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/assignments`,
      'POST',
      { team_id: Number(previous.teamId) }
    );
    if (!teamResult.ok) throw new Error(`team restore HTTP ${teamResult.status} ${JSON.stringify(teamResult.data)}`);
  }
  if (previous.assigneeId) {
    const agentResult = await cwFetch(
      job,
      config,
      `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/assignments`,
      'POST',
      { assignee_id: Number(previous.assigneeId) }
    );
    if (!agentResult.ok) throw new Error(`agent restore HTTP ${agentResult.status} ${JSON.stringify(agentResult.data)}`);
  }
  await logJob(job, `Previous assignment restored for conversation #${conversationId} after send failure`, 'info');
}

function extractConversationAssignment(conversation = {}) {
  return {
    assigneeId: String(
      conversation?.assignee_id
      ?? conversation?.meta?.assignee?.id
      ?? conversation?.assignee?.id
      ?? ''
    ).trim(),
    teamId: String(
      conversation?.team_id
      ?? conversation?.meta?.team?.id
      ?? conversation?.team?.id
      ?? ''
    ).trim(),
  };
}

function normalizeLabelList(labels) {
  return (Array.isArray(labels) ? labels : [])
    .map((label) => typeof label === 'string' ? label : (label?.title || label?.name || ''))
    .map((label) => String(label).trim())
    .filter(Boolean);
}

// Every campaign marker write (pending, sent, failed, with or without a reply
// assignment) goes through the locked read-merge-write-verify writer.
async function updateCampaignMarkerSafely(job, config, conversationId, marker) {
  return updateCampaignAttributes({
    accountId: config.accountId,
    conversationId,
    readConversation: () => requireConversationDetails(job, config, conversationId),
    writeAttributes: (attributes) => postConversationAttributes(job, config, conversationId, attributes),
    buildChanges: (attrs) => buildCampaignMarkerChanges({ ...marker, attrs }),
    onRetry: ({ attempt, problems }) => logJob(
      job,
      `Campaign marker on conversation #${conversationId} did not verify on attempt ${attempt} (${problems.join('; ')}); retrying`,
      'warn'
    ),
  });
}

// No transport-level retries: resending this hash seconds later could erase
// keys written in between. Transient failures are marked retryable so the
// writer starts over with a fresh read.
async function postConversationAttributes(job, config, conversationId, attributes) {
  let r;
  try {
    r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/custom_attributes`, 'POST', {
      custom_attributes: attributes
    }, 0);
  } catch (err) {
    err.retryable = true;
    throw err;
  }
  if (!r.ok) {
    const err = new Error(`Campaign marker failed: HTTP ${r.status} ${JSON.stringify(r.data)}`);
    err.retryable = TRANSIENT_STATUS.has(r.status);
    throw err;
  }
}

async function requireConversationDetails(job, config, conversationId) {
  const details = await getConversationDetails(job, config, conversationId);
  if (!details) {
    throw new Error(`Conversation #${conversationId} could not be refreshed while finalizing its campaign marker`);
  }
  return details;
}

async function applyPostSendConversationStatus(job, runtime, conversationId, currentStatus = '') {
  const { config, settings } = runtime;
  const status = settings.postSendConversationStatus || 'open';
  if (!conversationId || !status) return true;
  if (String(currentStatus || '').toLowerCase() === status) {
    await logJob(job, `Conversation #${conversationId} already ${status}`, 'info');
    return true;
  }

  const r = await cwFetch(
    job,
    config,
    `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/toggle_status`,
    'POST',
    { status },
    2
  );

  if (r.ok) {
    await logJob(job, `Conversation #${conversationId} status set to ${status}`, 'ok');
    return true;
  }

  await logJob(job, `Conversation status change failed for #${conversationId}: HTTP ${r.status} ${JSON.stringify(r.data)}`, 'warn');
  return false;
}

async function assignConversation(job, runtime, conversationId, row) {
  const { config, settings } = runtime;
  if (!settings.autoAssign) return true;
  if (isDeferredReplyAssignment(settings)) {
    await logJob(job, `Assignment deferred until customer reply for conversation #${conversationId}`, 'info');
    return true;
  }
  const targetId = resolveAssignmentTarget(row, settings);
  if (!targetId) {
    await logJob(job, `No assignment target for ${row.name || row.phone_number}`, 'warn');
    return false;
  }
  const body = settings.assignmentTargetType === 'team'
    ? { team_id: Number(targetId) }
    : { assignee_id: Number(targetId) };
  const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations/${conversationId}/assignments`, 'POST', body);
  if (!r.ok) {
    await logJob(job, `Assignment failed for conversation #${conversationId}: HTTP ${r.status} ${JSON.stringify(r.data)}`, 'warn');
    return false;
  }
  return true;
}

async function checkJobDelivery(job, config) {
  const sent = Array.isArray(job.sentTrack) ? job.sentTrack : [];
  if (!sent.length) {
    return { checked: 0, confirmed: 0, failed: 0 };
  }
  await logJob(job, `Delivery check started for ${sent.length} sent messages`, 'info');
  let checked = 0;
  let confirmed = 0;
  let failed = 0;
  job.deliveryFailures = [];

  for (const item of sent) {
    checked++;
    const row = item.row || {};
    try {
      const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/conversations/${item.convId}/messages`, 'GET', undefined, 2);
      if (!r.ok) {
        await logJob(job, `Delivery check failed for conversation #${item.convId}: HTTP ${r.status}`, 'warn');
        continue;
      }
      const messages = r.data?.payload || [];
      const msg = item.msgId
        ? messages.find((message) => Number(message.id) === Number(item.msgId))
        : [...messages].reverse().find((message) => message.message_type === 1);
      if (!msg) {
        await logJob(job, `Delivery message not found in conversation #${item.convId}`, 'warn');
        continue;
      }
      if (msg.status === 'failed') {
        const externalErr = msg.content_attributes?.external_error || msg.external_error || msg.message_status_error || msg;
        const code = extractWhatsAppErrorCode(JSON.stringify(externalErr));
        if (!job.failedRecords.some((record) => String(record.phone) === String(row.phone_number || '') && String(record.raw_error).includes(String(item.msgId || item.convId)))) {
          recordFailure(job, row, code, `async delivery failed msg=${item.msgId || ''} conv=${item.convId}: ${JSON.stringify(externalErr)}`, false);
        }
        if (!PERMANENT_WA_ERRORS.has(code) && item.msgId) {
          job.deliveryFailures.push({
            row,
            convId: item.convId,
            msgId: item.msgId,
            code,
          });
        }
        failed++;
        await logJob(job, `Async delivery failed: ${row.name || row.phone_number || item.convId} — ${JSON.stringify(externalErr)}`, 'error');
      } else {
        confirmed++;
      }
    } catch (err) {
      await logJob(job, `Delivery check error for conversation #${item.convId}: ${err.message}`, 'warn');
    }
    if (checked < sent.length) await sleep(200);
  }

  job.deliveryCheck = {
    checked,
    confirmed,
    failed,
    checkedAt: new Date().toISOString(),
    retryable: job.deliveryFailures.length,
  };
  if (failed) job.status = job.status === 'completed' ? 'completed_with_errors' : job.status;
  job.updatedAt = new Date().toISOString();
  await logJob(job, `Delivery check finished: ${confirmed} confirmed, ${failed} failed`, failed ? 'warn' : 'ok');
  return job.deliveryCheck;
}

async function retryJobDeliveryFailures(job, config, email) {
  const failures = Array.isArray(job.deliveryFailures) ? job.deliveryFailures : [];
  if (!failures.length) return { retried: 0, success: 0, failed: 0 };

  const sentTotal = Array.isArray(job.sentTrack) ? job.sentTrack.length : 0;
  const failureRate = sentTotal ? failures.length / sentTotal : 0;
  if (failureRate > 0.9) {
    const err = new Error(`Failure rate is too high (${Math.round(failureRate * 100)}%). Review template/inbox before retrying.`);
    err.status = 409;
    throw err;
  }

  await logJob(job, `Retry failed delivery started for ${failures.length} messages`, 'warn');
  const remaining = [];
  let success = 0;
  let failed = 0;
  let limitError = '';

  for (let i = 0; i < failures.length; i++) {
    const item = failures[i];
    const row = item.row || {};
    if (i > 0) await sleep(10000);
    try {
      const r = await sendCampaignMessage(
        job,
        config,
        `/api/v1/accounts/${config.accountId}/conversations/${item.convId}/messages/${item.msgId}/retry`,
        undefined,
        2,
        email,
      );
      if (!r.ok) throw new Error(`HTTP ${r.status} ${JSON.stringify(r.data)}`);
      success++;
      await logJob(job, `Retry sent: ${row.name || row.phone_number || item.convId} — message #${item.msgId}`, 'ok');
    } catch (err) {
      if (err instanceof MessageQuotaError) {
        limitError = err.message;
        remaining.push(...failures.slice(i));
        await logJob(job, limitError, 'warn');
        break;
      }
      failed++;
      remaining.push(item);
      recordFailure(job, row, item.code, `retry failed msg=${item.msgId} conv=${item.convId}: ${err.message}`, true);
      await logJob(job, `Retry failed: ${row.name || row.phone_number || item.convId} — ${err.message}`, 'error');
    }
  }

  job.deliveryFailures = remaining;
  job.lastRetry = {
    retried: success + failed,
    success,
    failed,
    ...(limitError ? { limitError } : {}),
    retriedAt: new Date().toISOString(),
  };
  job.updatedAt = new Date().toISOString();
  await logJob(job, `Retry finished: ${success} success, ${failed} failed`, failed ? 'warn' : 'ok');
  return job.lastRetry;
}

function resolveAssignmentTarget(row, settings) {
  if (settings.assignmentMode === 'fixed_agent') return settings.fixedTargetId;
  const value = String(row[settings.assignmentValueColumn] || row[settings.attrCol] || '').trim();
  return settings.assignmentMap[value] || '';
}

function assertReplyAssignmentSettings(settings) {
  if (!isDeferredReplyAssignment(settings)) return;
  if (settings.assignmentMode === 'on_reply_team' && !settings.fixedTargetId) {
    throw new Error('Reply-based assignment requires selecting an Agent or Team');
  }
  if (settings.assignmentMode === 'on_reply_rules') {
    if (!settings.replyRoutingRules.length) {
      throw new Error('Reply routing requires at least one valid Label, Custom Attribute, or fallback rule');
    }
    const fallbackCount = settings.replyRoutingRules.filter((rule) => rule.conditionType === 'fallback').length;
    if (fallbackCount > 1) throw new Error('Reply routing supports only one fallback rule');
    const fallbackIndex = settings.replyRoutingRules.findIndex((rule) => rule.conditionType === 'fallback');
    if (fallbackIndex >= 0 && fallbackIndex !== settings.replyRoutingRules.length - 1) {
      throw new Error('Reply routing fallback rule must be last');
    }
    const mismatchedAttribute = settings.replyRoutingRules.find((rule) => (
      rule.conditionType === 'custom_attribute' && rule.attributeKey !== settings.attrCol
    ));
    if (mismatchedAttribute) {
      throw new Error(`Reply rule "${mismatchedAttribute.name}" must use the configured Custom Attribute column "${settings.attrCol}"`);
    }
  }
}

async function assertReplyAssignmentTargetsExist(job, runtime) {
  const { config, settings } = runtime;
  if (!isDeferredReplyAssignment(settings)) return;

  const targets = settings.assignmentMode === 'on_reply_rules'
    ? settings.replyRoutingRules.map((rule) => ({
      type: rule.targetType,
      id: String(rule.targetId),
    }))
    : [{ type: settings.assignmentTargetType, id: String(settings.fixedTargetId) }];
  const types = new Set(targets.map((target) => target.type));

  const availableByType = { team: new Set(), agent: new Set() };
  if (types.has('team')) {
    const r = await cwFetch(job, config, `/api/v1/accounts/${config.accountId}/teams`, 'GET');
    if (!r.ok) {
      throw new Error(`Reply-routing Teams could not be verified: HTTP ${r.status} ${JSON.stringify(r.data)}`);
    }
    const teams = Array.isArray(r.data) ? r.data : (r.data?.payload || []);
    teams.forEach((team) => {
      if (team?.id != null) availableByType.team.add(String(team.id));
    });
  }
  if (types.has('agent')) {
    const r = await cwFetch(
      job,
      config,
      `/api/v1/accounts/${config.accountId}/inbox_members/${settings.inboxId}`,
      'GET'
    );
    if (!r.ok) {
      throw new Error(`Reply-routing Agents could not be verified: HTTP ${r.status} ${JSON.stringify(r.data)}`);
    }
    const agents = Array.isArray(r.data) ? r.data : (r.data?.payload || []);
    agents.forEach((agent) => {
      if (agent?.id != null) availableByType.agent.add(String(agent.id));
    });
  }

  for (const type of ['team', 'agent']) {
    const missing = [...new Set(
      targets
        .filter((target) => target.type === type && !availableByType[type].has(target.id))
        .map((target) => target.id)
    )];
    if (missing.length) {
      const label = type === 'team' ? 'Team' : 'Agent';
      throw new Error(`Reply-routing ${label} IDs do not exist in Chatwoot: ${missing.join(', ')}`);
    }
  }
}

function buildReplyAssignment(settings, campaignKey, contactId, row, labels) {
  if (!isDeferredReplyAssignment(settings)) return null;

  if (settings.assignmentMode === 'on_reply_rules') {
    const route = resolveReplyRoutingRule(settings.replyRoutingRules, {
      campaignLabel: settings.labelName,
      labels,
      customAttributes: settings.attrCol ? { [settings.attrCol]: row[settings.attrCol] } : {},
      row,
    });
    if (!route) {
      throw new Error(`No reply-routing rule matched ${row.name || row.phone_number || `contact #${contactId}`}`);
    }
    return {
      mode: 'on_reply_target',
      targetType: route.targetType,
      targetId: route.targetId,
      targetName: route.targetName,
      inboxId: settings.inboxId,
      assignmentKey: `${campaignKey}:${settings.inboxId}:${contactId}`,
      ruleId: route.id,
      ruleName: route.name,
      condition: describeReplyRoutingRule(route),
    };
  }

  return {
    mode: 'on_reply_target',
    targetType: settings.assignmentTargetType,
    targetId: settings.fixedTargetId,
    targetName: settings.fixedTargetName,
    inboxId: settings.inboxId,
    assignmentKey: `${campaignKey}:${settings.inboxId}:${contactId}`,
    ruleId: `fixed_${settings.assignmentTargetType}`,
    ruleName: `Fixed reply ${settings.assignmentTargetType === 'team' ? 'Team' : 'Agent'}`,
    condition: 'all campaign replies',
  };
}

function isDeferredReplyAssignment(settings) {
  return Boolean(settings.autoAssign && ['on_reply_team', 'on_reply_rules'].includes(settings.assignmentMode));
}

function describeReplyRoutingRule(rule) {
  if (rule.conditionType === 'fallback') return 'fallback';
  if (rule.conditionType === 'label') return `label ${rule.operator} ${rule.value}`;
  return `${rule.attributeKey} ${rule.operator} ${rule.value}`;
}

async function loadTemplateDefinition(job, runtime) {
  const { config, settings } = runtime;
  const r = await cwFetch(
    job,
    config,
    `/api/v1/accounts/${config.accountId}/inboxes/${settings.inboxId}`,
    'GET'
  );
  if (!r.ok) {
    throw new Error(`Template preflight could not read Inbox #${settings.inboxId}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  }

  const definition = findApprovedTemplateDefinition(r.data, settings.templateName, settings.templateLang);
  if (definition) return definition;

  const metaDefinition = await findApprovedMetaTemplate(r.data, settings.templateName, settings.templateLang);
  if (metaDefinition) return metaDefinition;

  const available = listApprovedTemplateNames(r.data);
  const suffix = available.length
    ? ` Available approved templates: ${available.slice(0, 20).join(', ')}`
    : ' No approved templates were returned by this Inbox.';
  throw new Error(
    `Template "${settings.templateName}" (${settings.templateLang}) is not approved or does not exist in Inbox #${settings.inboxId}.${suffix}`
  );
}

function buildTemplatePayload(row, settings, templateDefinition = null) {
  const body = buildBodyParams(row, settings);
  const processed = {};
  if (Object.keys(body).length) processed.body = body;
  if (settings.headerMediaUrl && settings.headerMediaType) {
    processed.header = { media_url: settings.headerMediaUrl, media_type: settings.headerMediaType };
  }
  return {
    content: renderMessageContent(row, settings, templateDefinition?.body),
    message_type: 'outgoing',
    private: false,
    content_type: 'text',
    content_attributes: {},
    template_params: {
      name: templateDefinition?.name || settings.templateName,
      category: templateDefinition?.category || settings.templateCategory,
      language: templateDefinition?.language || settings.templateLang,
      processed_params: processed,
    },
  };
}

function buildBodyParams(row, settings) {
  const mapping = parseParamMap(settings.bodyParams);
  const body = {};
  Object.keys(mapping).forEach((key) => {
    const raw = resolveMappedValue(row, mapping[key]);
    body[key] = settings.normalizeVars ? normalizeForWhatsApp(raw) : raw;
  });
  return body;
}

function renderMessageContent(row, settings, templateBody = '') {
  let content = String(templateBody || settings.messageContent || '').trim();
  const body = buildBodyParams(row, settings);
  Object.keys(body).forEach((key) => {
    content = content.replace(new RegExp(`\\{\\{\\s*${escapeRegExp(key)}\\s*\\}\\}`, 'g'), body[key]);
  });
  return content || `WhatsApp template: ${settings.templateName}`;
}

function assertTemplateMappings(rows, settings, expectedVariables = null) {
  const variables = (expectedVariables || extractTemplateVariables(settings.messageContent))
    .map(normalizeTemplateVariableKey);
  const mapping = parseParamMap(settings.bodyParams);
  const mappingKeys = Object.keys(mapping);
  const missingKeys = variables.filter((variable) => !Object.prototype.hasOwnProperty.call(mapping, variable));
  const unexpectedKeys = mappingKeys.filter((key) => !variables.includes(key));
  if (missingKeys.length || unexpectedKeys.length || mappingKeys.length !== variables.length) {
    const expected = variables.length ? variables.join(', ') : 'none';
    const actual = mappingKeys.length ? mappingKeys.join(', ') : 'none';
    throw new Error(
      `Template "${settings.templateName}" expects ${variables.length} BODY parameter(s) [${expected}], but Body Variables Mapping sends ${mappingKeys.length} [${actual}].`
    );
  }
  if (!variables.length) return true;
  const badRow = rows.find((row) => variables.some((variable) => !String(resolveMappedValue(row, mapping[variable]) || '').trim()));
  if (badRow) throw new Error(`Empty template variable value in row: ${badRow.name || badRow.phone_number}`);
  return true;
}

function resolveMappedValue(row, token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  if (Object.prototype.hasOwnProperty.call(row, clean)) return row[clean] || '';
  const wrapped = clean.match(/^\{\{\s*([^}]+)\s*\}\}$/);
  if (wrapped && Object.prototype.hasOwnProperty.call(row, wrapped[1])) return row[wrapped[1]] || '';
  return clean;
}

function normalizeForWhatsApp(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/\n{2,}/g, ' - ');
  s = s.replace(/\n/g, ' ');
  s = s.replace(/\t/g, ' ');
  s = s.replace(/[ ]{2,}/g, ' ');
  s = s.trim();
  if (s.length > 1024) s = `${s.slice(0, 1021)}...`;
  return s;
}

function buildSourceId(row, settings) {
  const phone = String(row.phone_number || '').replace(/\s/g, '');
  let raw = phone;
  if (settings.sourceMode === 'column') {
    raw = settings.sourceColumn ? String(row[settings.sourceColumn] || '').trim() : '';
  }
  return normPhone(raw);
}

function validatedSourceId(row, settings) {
  const sourceId = buildSourceId(row, settings);
  if (!/^\d{1,15}$/.test(sourceId)) {
    throw new Error(`Invalid WhatsApp source_id "${sourceId}". It must be digits only, 1-15 chars.`);
  }
  return sourceId;
}

function getInboxSourceId(contact, inboxId, wantedSourceId = '') {
  const inboxes = contact?.contact_inboxes || [];
  const match = inboxes.find((item) => (
    String(item.inbox?.id) === String(inboxId)
    && (!wantedSourceId || String(item.source_id) === String(wantedSourceId))
  ));
  return match?.source_id || '';
}

function getConversationInboxId(conversation) {
  return conversation?.inbox_id
      ?? conversation?.inboxId
      ?? conversation?.inbox?.id
      ?? conversation?.meta?.inbox_id
      ?? conversation?.meta?.inbox?.id
      ?? conversation?.additional_attributes?.inbox_id
      ?? null;
}

function conversationSortTime(conversation) {
  const value = conversation?.last_activity_at || conversation?.updated_at || conversation?.created_at || 0;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function extractWhatsAppErrorCode(errorMsg) {
  const s = String(errorMsg || '');
  const patterns = [/"code"\s*:\s*(\d{6})/, /"error_code"\s*:\s*"?(\d{6})"?/, /\b(13[0-9]{4})\b/];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return Number(m[1]);
  }
  return null;
}

function extractHttpStatusCode(errorMsg) {
  const match = String(errorMsg || '').match(/\bHTTP\s+(\d{3})\b/i);
  return match ? `HTTP ${match[1]}` : '';
}

function recordFailure(job, row, code, rawMessage, retryAttempted, metadata = {}) {
  job.failedRecords.push({
    phone: row.phone_number || '',
    name: row.name || '',
    error_code: code || '',
    error_description: describeFailureCode(code),
    timestamp: new Date().toISOString(),
    retry_attempted: retryAttempted ? 'yes' : 'no',
    raw_error: rawMessage || '',
    ...metadata,
  });
}

export function selectFailedSendRows(job, rows) {
  const used = new Set();
  const selected = [];
  for (const failure of job.failedRecords || []) {
    if (failure.kind && failure.kind !== 'send') continue;
    if (/^(?:async delivery failed|retry failed)\b/i.test(String(failure.raw_error || ''))) continue;
    if (PERMANENT_WA_ERRORS.has(Number(failure.error_code))) continue;
    const matchesRecord = (row) => (
      normPhone(row.phone_number) === normPhone(failure.phone)
      && String(row.name || '') === String(failure.name || '')
    );
    let index = Number.isInteger(failure.rowIndex) && matchesRecord(rows[failure.rowIndex] || {})
      ? failure.rowIndex : -1;
    if (index < 0) {
      const matches = rows.map((row, i) => (!used.has(i) && matchesRecord(row) ? i : -1)).filter((i) => i >= 0);
      if (matches.length !== 1) {
        const err = new Error(`Cannot safely identify failed row for ${failure.phone || failure.name}: ${matches.length} matching saved rows. Download the failed CSV and retry this row manually.`);
        err.status = 409;
        throw err;
      }
      [index] = matches;
    }
    if (used.has(index)) continue;
    used.add(index);
    selected.push(rows[index]);
  }
  return selected;
}

function describeFailureCode(code) {
  const value = String(code || '');
  if (!value) return 'unknown';
  if (value.startsWith('HTTP ')) return `Chatwoot API error ${value.slice(5)}`;
  return describeWhatsAppError(Number(code) || code);
}

function describeWhatsAppError(code) {
  if (!code) return 'unknown';
  if (code === 131026) return 'message undeliverable / possible temporary issue';
  if (code === 132000) return 'template params count mismatch';
  if (PERMANENT_WA_ERRORS.has(code)) return 'permanent WhatsApp/template/account error';
  return `WhatsApp error ${code}`;
}

function enqueueJob(jobId, queueKey, queueGroup = 'send') {
  const limiter = queueGroup === 'contacts' ? contactQueueLimiter : sendQueueLimiter;
  const current = queueChains.get(queueKey) || Promise.resolve();
  const next = current
    .then(() => limiter(() => runJob(jobId)))
    .catch((err) => console.error('[jobs] queue error:', err))
    .finally(() => {
      if (queueChains.get(queueKey) === next) queueChains.delete(queueKey);
    });
  queueChains.set(queueKey, next);
}

function createLimiter(max) {
  let active = 0;
  const waiting = [];

  function drain() {
    if (active >= max) return;
    const next = waiting.shift();
    if (next) next();
  }

  return async function limit(fn) {
    if (active >= max) {
      await new Promise((resolve) => waiting.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      drain();
    }
  };
}

function getQueueInfo(type, settings, config) {
  if (type === 'send' && settings.inboxId) {
    return {
      key: `account:${config.accountId}:inbox:${settings.inboxId}`,
      label: `Inbox #${settings.inboxId}`,
      group: 'send',
    };
  }
  return {
    key: `account:${config.accountId}:contacts`,
    label: type === 'upload' ? `Contacts queue / Account #${config.accountId}` : `Account #${config.accountId}`,
    group: type === 'upload' ? 'contacts' : 'send',
  };
}

function summarizeJob(job) {
  const { sentTrack, failedRecords, deliveryFailures, ...summary } = job || {};
  summary.sentTrackCount = Array.isArray(sentTrack) ? sentTrack.length : 0;
  summary.failedRecordsCount = Array.isArray(failedRecords) ? failedRecords.length : 0;
  summary.deliveryFailuresCount = Array.isArray(deliveryFailures) ? deliveryFailures.length : 0;
  summary.active = isActiveJob(job);
  return summary;
}

function jobMatchesSearch(job, query) {
  const needle = normalizeSearchText(query);
  if (!needle) return true;
  const haystack = normalizeSearchText([
    job?.id,
    job?.type,
    job?.status,
    job?.operatorName,
    job?.queueLabel,
    job?.settings?.labelName,
    job?.settings?.originalLabelName,
    job?.settings?.templateName,
  ].filter(Boolean).join(' '));
  return haystack.includes(needle);
}

function normalizeSearchText(value) {
  return String(value || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, '');
}

function incrementUploadCounter(job, status) {
  if (status === 'new') job.counters.new++;
  else if (status === 'updated') job.counters.updated++;
  else job.counters.failed++;
}

function normPhone(value) {
  return String(value || '').replace(/[^\d]/g, '');
}

function normalizePhoneForChatwoot(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const compact = raw.replace(/[\s()-]/g, '');
  const digits = normPhone(compact);
  if (!digits) return '';
  if (compact.startsWith('+')) return `+${digits}`;
  if (compact.startsWith('00') && digits.length > 2) return `+${digits.slice(2)}`;
  if (digits.startsWith('0')) {
    throw new Error(`phone_number "${value}" must include country code, e.g. +966... or +20...`);
  }
  return `+${digits}`;
}

function hasUnsafePhoneFormat(value) {
  return /e[+-]|\./i.test(String(value || ''));
}

function extractId(data) {
  return data?.id || data?.payload?.contact?.id || data?.payload?.id || data?.contact?.id || null;
}

function ensureColumnExists(rows, column, label) {
  const headers = Object.keys(rows[0] || {});
  if (!headers.includes(column)) throw new Error(`${label} "${column}" is not in CSV. Existing columns: ${headers.join(', ')}`);
}

function safeKey(input) {
  const raw = String(input || '');
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  if (cleaned) return cleaned;
  let hash = 0;
  for (let i = 0; i < raw.length; i++) hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  return `key_${Math.abs(hash)}`;
}

function normalizeLabelTitle(input) {
  const raw = String(input || '').trim();
  return raw
    .replace(/[\s-]+/g, '_')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

function clampInt(value, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return min;
  return Math.max(min, Math.min(parsed, max));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function logJob(job, message, level = 'info') {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, message });
  await fs.appendFile(getJobLogPath(job.id), `${line}\n`, 'utf8');
}

async function writeFailedCsv(job) {
  if (!job.failedRecords.length) return;
  const headers = ['phone', 'name', 'error_code', 'error_description', 'timestamp', 'retry_attempted', 'raw_error'];
  const rows = [headers.join(',')].concat(job.failedRecords.map((record) => headers.map((h) => csvEscape(record[h])).join(',')));
  await fs.writeFile(getJobFailedPath(job.id), rows.join('\n'), 'utf8');
}

function csvEscape(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function clearJobFiles(jobId) {
  await Promise.allSettled([
    fs.rm(getJobLogPath(jobId), { force: true }),
    fs.rm(getJobFailedPath(jobId), { force: true }),
  ]);
}

async function discardJob(jobId) {
  await Promise.allSettled([
    fs.rm(getJobPath(jobId), { force: true }),
    fs.rm(getJobInputPath(jobId), { force: true }),
    fs.rm(getJobLogPath(jobId), { force: true }),
    fs.rm(getJobFailedPath(jobId), { force: true }),
  ]);
}

async function listJobs() {
  await ensureStore();
  const files = await fs.readdir(JOBS_DIR).catch(() => []);
  const jobs = [];
  for (const file of files.filter((item) => item.endsWith('.json') && !item.endsWith('-input.json'))) {
    const job = await readJob(path.basename(file, '.json'));
    if (job) jobs.push(job);
  }
  return jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function readJob(id) {
  try {
    const raw = await fs.readFile(getJobPath(id), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeJob(job) {
  await ensureStore();
  await fs.writeFile(getJobPath(job.id), JSON.stringify(job, null, 2), 'utf8');
}

async function writeJobInput(jobId, type, rows, settings) {
  const safeSettings = sanitizeSettings(settings || {});
  safeSettings.apiToken = '';
  await fs.writeFile(getJobInputPath(jobId), JSON.stringify({ type, rows, settings: safeSettings }, null, 2), 'utf8');
}

async function readJobInput(jobId) {
  try {
    const raw = await fs.readFile(getJobInputPath(jobId), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isActiveJob(job) {
  return Boolean(job?.id && ['queued', 'running'].includes(job.status) && activeJobs.has(job.id));
}

function getJobPath(id) {
  return path.join(JOBS_DIR, `${id}.json`);
}

function getJobInputPath(id) {
  return path.join(JOBS_DIR, `${id}-input.json`);
}

function getJobLogPath(id) {
  return path.join(JOBS_DIR, `${id}.log`);
}

function getJobFailedPath(id) {
  return path.join(JOBS_DIR, `${id}-failed.csv`);
}
