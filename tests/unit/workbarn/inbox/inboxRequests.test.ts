import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InboxBackfillState, InboxInsightsState, InboxReminder } from '@/common/platformTypes';
import { WorkbarnService } from '@/process/services/workbarn';

describe('Messages insights through the platform service', () => {
  let root: string;
  let service: WorkbarnService;
  afterEach(() => {
    service.knowledge.store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const start = (): void => {
    const reports = path.join(process.cwd(), 'reports');
    fs.mkdirSync(reports, { recursive: true });
    root = fs.mkdtempSync(path.join(reports, 'inbox-requests-'));
    service = new WorkbarnService(root);
  };

  it('answers the four page requests and tells listeners about changes', async () => {
    start();
    const empty: InboxInsightsState = {
      reminders: [],
      topics: [],
      backfill: { running: false, paused: false, from: null, total: 0, done: 0, error: null },
    };
    expect(await service.request('inboxInsights')).toEqual(empty);
    expect(service.inboxInsights()).toEqual(empty);

    const pushed: InboxInsightsState[] = [];
    const stop = service.onInboxInsights((state) => pushed.push(state));
    const due: InboxReminder[][] = [];
    const stopDue = service.onInboxReminderDue((items) => due.push(items));

    // The scan can be started, paused and resumed from the page; the pause is saved.
    const started = (await service.request('inboxBackfill', { op: 'start' })) as InboxBackfillState;
    expect(started).toMatchObject({ running: true, paused: false });
    expect(Date.parse(started.from ?? '')).toBeLessThan(Date.now() - 182 * 86_400_000);
    expect(await service.request('inboxBackfill', { op: 'pause' })).toMatchObject({ running: false, paused: true });
    expect(pushed.at(-1)?.backfill.paused).toBe(true);
    const saved = JSON.parse(
      fs.readFileSync(path.join(root, 'data', 'knowledge', 'mail', 'backfill.json'), 'utf8')
    ) as { paused: boolean };
    expect(saved.paused).toBe(true);
    expect(await service.request('inboxBackfill', { op: 'resume' })).toMatchObject({ running: true, paused: false });
    await expect(service.request('inboxBackfill', { op: 'erase' })).rejects.toThrow('Unknown scan operation');

    // "No need to reply" answers with the new state and reaches the listeners.
    service.insights.reminders.add({
      key: 'gmail-me:m1',
      provider: 'gmail',
      accountId: 'gmail-me',
      from: 'Alice <alice@partner.example>',
      subject: 'Contract terms',
      reason: 'Could you confirm?',
      since: new Date(Date.now() - 3_600_000).toISOString(),
    });
    const [reminder] = service.inboxInsights().reminders;
    expect(reminder).toMatchObject({ key: 'gmail-me:m1', lastRemindedAt: null });
    expect(fs.existsSync(path.join(root, 'data', 'platform', 'inbox-reminders.json'))).toBe(true);
    const after = (await service.request('inboxReminderDismiss', { id: reminder.id })) as InboxInsightsState;
    expect(after.reminders).toEqual([]);
    expect(pushed.at(-1)?.reminders).toEqual([]);

    await expect(service.request('inboxTopic', { id: 'topic_missing' })).rejects.toThrow('no longer exists');

    stop();
    stopDue();
    const count = pushed.length;
    await service.request('inboxBackfill', { op: 'pause' });
    expect(pushed).toHaveLength(count);
    expect(due).toEqual([]);
  });
});
