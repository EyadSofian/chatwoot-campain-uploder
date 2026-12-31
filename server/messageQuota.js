import fs from 'node:fs/promises';
import path from 'node:path';

export const DAILY_MESSAGE_LIMIT = 300;
export const CAMPAIGN_MESSAGE_LIMIT = 150;
export const MESSAGE_QUOTA_TIMEZONE = 'Africa/Cairo';
export const messageLimitsEnabled = process.env.CAMPAIGN_SEND_LIMITS_ENABLED === 'true';

const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: MESSAGE_QUOTA_TIMEZONE });

export class MessageQuotaError extends Error {
  constructor(message, status = 429) {
    super(message);
    this.status = status;
  }
}

export function checkCampaignSize(rows) {
  if (rows > CAMPAIGN_MESSAGE_LIMIT) {
    throw new MessageQuotaError(`الحد الأقصى لكل كامبين أو برودكاست ${CAMPAIGN_MESSAGE_LIMIT} رسالة.`, 400);
  }
}

export function createMessageQuota(dataDir, now = () => new Date()) {
  const root = path.join(dataDir, 'message-quota');
  const key = (value) => Buffer.from(String(value)).toString('base64url');
  const dailyDir = (email, day) => path.join(root, 'days', day, key(String(email).trim().toLowerCase()));

  async function usage(email) {
    const day = dayFormat.format(now());
    const used = (await listSlots(dailyDir(email, day), DAILY_MESSAGE_LIMIT)).size;
    return { day, timezone: MESSAGE_QUOTA_TIMEZONE, used, remaining: DAILY_MESSAGE_LIMIT - used,
      dailyLimit: DAILY_MESSAGE_LIMIT, campaignLimit: CAMPAIGN_MESSAGE_LIMIT };
  }

  async function checkDaily(email, count = 1) {
    const { remaining } = await usage(email);
    if (count > remaining) throw dailyLimitError(remaining);
  }

  async function reserve(email, campaignId, previouslySent = 0) {
    if (!email || !campaignId) throw new MessageQuotaError('سجّل الدخول وابدأ الإرسال بحساب مستخدم محدد.', 409);
    const day = dayFormat.format(now());
    const campaignDir = path.join(root, 'campaigns', key(campaignId));
    const campaignSlot = await claimSlot(campaignDir, CAMPAIGN_MESSAGE_LIMIT, previouslySent);
    if (!campaignSlot) throw new MessageQuotaError(`الكامبين أو البرودكاست وصل لحد ${CAMPAIGN_MESSAGE_LIMIT} رسالة.`);

    try {
      const dailySlot = await claimSlot(dailyDir(email, day), DAILY_MESSAGE_LIMIT);
      if (!dailySlot) throw dailyLimitError(0);
    } catch (error) {
      await fs.unlink(campaignSlot);
      throw error;
    }
  }

  return { usage, checkDaily, reserve };
}

function dailyLimitError(remaining) {
  return new MessageQuotaError(`المتبقي من حدّك اليومي ${remaining} من ${DAILY_MESSAGE_LIMIT} رسالة. الحد بيتجدد عند منتصف الليل بتوقيت القاهرة.`);
}

async function listSlots(directory, limit) {
  let files;
  try {
    files = await fs.readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw error;
  }
  return new Set(files.filter(file => /^(0|[1-9]\d*)$/.test(file) && Number(file) < limit));
}

// Exclusive creation is atomic across queues and processes sharing the volume.
// Keep slots after attempting delivery, including crashes or ambiguous provider responses.
async function claimSlot(directory, limit, skipped = 0) {
  await fs.mkdir(directory, { recursive: true });
  const existing = await listSlots(directory, limit);
  for (let i = Math.max(0, skipped); i < limit; i++) {
    if (existing.has(String(i))) continue;
    const slot = path.join(directory, String(i));
    try {
      const handle = await fs.open(slot, 'wx', 0o600);
      await handle.close();
      return slot;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return null;
}
