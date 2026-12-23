import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { archiveClient, productionStore } from '@rent/database-d1';
import { previewGeneration } from '@rent/database';
import { initializeArchive, archiveRequest, restoreArchive } from '../recovery-archive';
import { readRecovery, planRecovery } from '../recover-live';
import { stageProduction } from '../live-migration';
import { input, archiveConfig } from './production-fixture';
import { rehearsal } from './rental-fixtures';

const payment = {
  operationId: 'demo-payment',
  expected: 'x',
  current: 'x',
  chargeId: 'recBill2M12',
  expectedBalanceCents: 70000,
  amountCents: 101,
  paidDate: '2026-12-09',
  method: 'Cash',
  label: 'Private receipt',
  notes: '',
};
async function exercise(run: (context: any) => Promise<void>) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'rent-backup-'));
  const path = join(dir, 'recovery.db');
  try {
    await rehearsal(async (db) => {
      const f = await input();
      const config = archiveConfig(f);
      await stageProduction(db, f);
      const baseline = await readRecovery(db);
      await initializeArchive(path, baseline, config);
      const requests: string[] = [];
      const faults = { before: false, after: false, reply: false };
      const transport = async (url: string, init: RequestInit) => {
        expect(url).toBe(config.ARCHIVE_URL);
        const body = String(init.body);
        requests.push(body);
        const { action } = JSON.parse(body);
        if ((faults.before && action === 'reserve') || (faults.after && action === 'commit'))
          throw Error('offline');
        const res = archiveRequest(path, config.ARCHIVE_TOKEN, new Request(url, init));
        if (faults.reply && action === 'commit') throw Error('acknowledgement lost');
        return res;
      };
      const archive = archiveClient(config, transport);
      const store = (binding = db) => productionStore(binding, payment.paidDate, undefined, archive);
      await run({ path, baseline, config, db, store, requests, faults, archive, now: f.now });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
it('restores receipts, linked edits and every generated bill with no further D1 read after commit', () =>
  exercise(async ({ path, config, baseline, db, store, requests, now }) => {
    const plan = await previewGeneration(store(), now);
    expect((await store().generateRents(plan.bills)).map((r: { status: string }) => r.status)).toEqual([
      'committed',
      'committed',
      'committed',
    ]);
    expect(
      (
        await store().saveProperty({
          operationId: 'edit',
          expected: 'x',
          current: 'x',
          kind: 'rename',
          id: 'recHouse',
          name: 'Private property',
        })
      ).status,
    ).toBe('committed');
    let offline = false;
    const binding = {
      prepare(sql: string) {
        if (offline) throw Error('D1 offline');
        return db.prepare(sql);
      },
      async batch(items: unknown[]) {
        const result = await db.batch(items);
        offline = true;
        return result;
      },
    };
    expect((await store(binding).recordPayment(payment)).status).toBe('committed');
    expect(offline).toBe(true);
    const restored = await restoreArchive(path, config);
    expect(restored.changes).toHaveLength(5);
    expect(restored.rows.find((e: any) => e.row.label === payment.label)?.row.amount_cents).toBe(101);
    expect(planRecovery(baseline.rows, baseline.rows, restored, baseline.manifest).changes).toHaveLength(5);
    expect(restored).toEqual(await readRecovery(db));
    for (const text of [readFileSync(path, 'utf8'), ...requests])
      expect(text).not.toMatch(/Private receipt|Private property|recBill2M12|demo-payment/);
    await expect(restoreArchive(path, { ...config, ARCHIVE_KEY: 'f'.repeat(64) })).rejects.toThrow();
  }));
it('blocks changes when the external reservation is unavailable', () =>
  exercise(async ({ db, store, baseline, faults }) => {
    faults.before = true;
    expect((await store().recordPayment(payment)).status).toBe('unknown');
    expect(await readRecovery(db)).toEqual(baseline);
  }));
it('never confirms a save by reading D1 alone when the recovery copy failed', () =>
  exercise(async ({ db, store, faults, archive, path, config }) => {
    faults.after = true;
    expect((await store().recordPayment(payment)).status).toBe('unknown');
    faults.after = false;
    await expect(archive.check(db)).rejects.toThrow();
    await expect(restoreArchive(path, config)).rejects.toThrow();
    expect((await store().recordPayment(payment)).status).toBe('unknown');
    expect((await readRecovery(db)).changes).toHaveLength(1);
  }));
it('treats a lost external acknowledgement as uncertain and never repeats the receipt', () =>
  exercise(async ({ store, faults, path, config, db }) => {
    faults.reply = true;
    expect((await store().recordPayment(payment)).status).toBe('unknown');
    faults.reply = false;
    expect((await restoreArchive(path, config)).changes).toHaveLength(1);
    expect((await store().recordPayment(payment)).status).toBe('committed');
    expect((await readRecovery(db)).changes).toHaveLength(1);
    expect(await restoreArchive(path, config)).toEqual(await readRecovery(db));
  }));
it('blocks restoration after a lost D1 result with no evidence of the outcome', () =>
  exercise(async ({ db, store, path, config }) => {
    let offline = false;
    const lost = {
      prepare(sql: string) {
        if (offline) throw Error('offline');
        return db.prepare(sql);
      },
      async batch(items: unknown[]) {
        await db.batch(items);
        offline = true;
        throw Error('lost');
      },
    };
    expect((await store(lost).recordPayment(payment)).status).toBe('unknown');
    await expect(restoreArchive(path, config)).rejects.toThrow();
    expect((await readRecovery(db)).changes).toHaveLength(1);
  }));
