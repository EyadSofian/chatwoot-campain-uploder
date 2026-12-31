import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkCampaignSize, createMessageQuota, MessageQuotaError } from '../server/messageQuota.js';

test('the 300-message allowance is per email, atomic across queues, and resets at Cairo midnight', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uploader-quota-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let now = new Date('2026-06-01T20:59:59Z');
  const stores = [createMessageQuota(dir, () => now), createMessageQuota(dir, () => now)];
  const [first, second] = stores;

  for (const campaign of ['first-campaign', 'second-campaign']) {
    for (let offset = 0; offset < 150; offset += 10) {
      await Promise.all(Array.from({ length: 10 }, (_, i) => stores[i % 2].reserve('one@example.com', campaign)));
    }
  }
  assert.equal((await second.usage('ONE@example.com')).used, 300);
  await assert.rejects(() => second.reserve('one@example.com', 'new-campaign'), MessageQuotaError);
  await assert.rejects(() => first.checkDaily('one@example.com', 1), MessageQuotaError);
  assert.equal((await first.usage('two@example.com')).remaining, 300);
  await assert.rejects(() => second.reserve('two@example.com', 'first-campaign'), /150/);
  await second.reserve('two@example.com', 'new-campaign');
  assert.equal((await first.usage('two@example.com')).used, 1);

  now = new Date('2026-06-01T21:00:00Z');
  assert.equal((await first.usage('one@example.com')).day, '2026-06-02');
  assert.equal((await first.usage('one@example.com')).remaining, 300);
  await assert.rejects(() => first.reserve('one@example.com', 'second-campaign'), /150/);
  await first.reserve('one@example.com', 'new-campaign');
  assert.equal((await second.usage('one@example.com')).used, 1);
  assert.doesNotThrow(() => checkCampaignSize(150));
  assert.throws(() => checkCampaignSize(151), { status: 400 });
});
