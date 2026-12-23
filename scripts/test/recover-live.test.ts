import { realpathSync, mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { digest } from '../rental-snapshot';
import { input } from './production-fixture';
import { rehearsal } from './rental-fixtures';
import { stageProduction } from '../live-migration';
import {
  saveCheckpoint,
  readRecovery,
  planRecovery,
  applyRecovery,
  checkpoint,
  restoreCheckpoint,
} from '../recover-live';
import { productionStore } from '@rent/database-d1';
import { previewGeneration } from '@rent/database';
import { randomBytes } from 'node:crypto';

it.each([
  "UPDATE OR IGNORE charges SET amount_cents=amount_cents+1 WHERE id='recBill1M12'",
  `INSERT OR IGNORE INTO payments(id,label,charge_id,amount_cents,paid_date)
   VALUES('recUntracked','Demo','recBill1M12',101,'2026-12-09')`,
])('rejects untracked changes even with conflict suppression: %s', async (sql) =>
  rehearsal(async (db) => {
    const { revision } = await stageProduction(db, await input());
    const before = await readRecovery(db);
    await expect(db.prepare(sql).run()).rejects.toThrow('missing write context');
    expect(await readRecovery(db)).toEqual(before);
    expect(await db.prepare('SELECT revision FROM rental_meta').first('revision')).toBe(revision);
  }),
);

it('journals billing, edits and a lost payment exactly once and proves restart safety', async () => {
  await rehearsal(async (db) => {
    const f = await input();
    await stageProduction(db, f);
    const store = () => productionStore(db, '2026-12-09');
    const plan = await previewGeneration(store(), f.now);
    const results = await store().generateRents(plan.bills);
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.status === 'committed')).toBe(true);
    expect((await previewGeneration(store(), f.now)).bills).toEqual([]);
    const receipt = {
      operationId: 'receipt',
      expected: 'ok',
      current: 'ok',
      chargeId: results[0]!.ids[0]!,
      expectedBalanceCents: plan.bills[0]!.amountCents,
      amountCents: 101,
      paidDate: '2026-12-09',
      method: 'Cash',
      label: 'Demo',
      notes: '',
    };
    const lost = {
      prepare: db.prepare.bind(db),
      async batch(stmts: D1PreparedStatement[]) {
        await db.batch(stmts);
        throw Error('lost');
      },
    } as unknown as D1Database;
    expect((await productionStore(lost, '2026-12-09').recordPayment(receipt)).status).toBe('committed');
    expect((await store().recordPayment(receipt)).status).toBe('committed');
    const change = {
      operationId: 'edit',
      expected: 'ok',
      current: 'ok',
      kind: 'rename' as const,
      id: 'recHouse',
      name: 'Revised',
    };
    expect((await store().saveProperty(change)).status).toBe('committed');
    expect((await store().saveProperty({ ...change, operationId: 'bad', id: 'recAbsent' })).status).toBe(
      'conflict',
    );
    await expect(db.prepare("UPDATE properties SET name='untracked'").run()).rejects.toThrow();
    const after = await readRecovery(db);
    expect(after.changes).toHaveLength(5);
    expect(after.changes.filter((c) => c.table === 'charges')).toHaveLength(3);
    const key = randomBytes(32),
      encoded = checkpoint(after, key);
    expect(encoded.includes('Revised')).toBe(false);
    expect(restoreCheckpoint(encoded, key)).toEqual(after);
    expect(() => restoreCheckpoint(encoded, randomBytes(32))).toThrow();
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'checkpoint-'));
    try {
      const file = saveCheckpoint(dir, after, key);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(restoreCheckpoint(readFileSync(file, 'utf8'), key)).toEqual(after);
      expect(() => saveCheckpoint(dir, after, key)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const before = f.data.entries;
    const planB = planRecovery(before, before, after, digest(f.data));
    expect(planB.changes).toHaveLength(5);
    const mapped = new Map(
      after.changes.filter((c) => !c.prior).map((c) => [c.record_id, 'recNew' + c.sequence]),
    );
    const missingReceipt = new Map(mapped);
    missingReceipt.delete(after.changes.find((c) => c.table === 'payments')!.record_id);
    expect(() => applyRecovery(planB, planB.approval, before, [], Infinity, missingReceipt)).toThrow(
      'missing destination',
    );
    expect(() => applyRecovery(planB, planB.approval, before, [])).toThrow('missing destination');
    const run = applyRecovery(planB, planB.approval, before, [], 2, mapped);
    expect(run.applied).toBe(2);
    const next = applyRecovery(planB, planB.approval, run.rows, run.ledger, Infinity, mapped);
    expect(next.applied).toBe(3);
    const archivedState = { snapshot: after, progress: run };
    const restarted = restoreCheckpoint<typeof archivedState>(checkpoint(archivedState, key), key);
    expect(restarted).toEqual(archivedState);
    expect(
      applyRecovery(
        planB,
        planB.approval,
        restarted.progress.rows,
        restarted.progress.ledger,
        Infinity,
        mapped,
      ),
    ).toEqual(next);
    expect(() => planRecovery(before, before, { ...after, manifest: 'bad' }, after.manifest)).toThrow();
    expect(applyRecovery(planB, planB.approval, next.rows, next.ledger).applied).toBe(0);
    expect(next.rows.find((e) => e.name === 'Properties')!.row.name).toBe('Revised');
    const mismatch = structuredClone(before);
    mismatch[0]!.row.name = 'unrelated';
    expect(() => planRecovery(before, mismatch, after, digest(f.data))).toThrow();
    expect(() =>
      planRecovery(before, before, { ...after, changes: after.changes.slice(1) }, digest(f.data)),
    ).toThrow();
    expect(() => applyRecovery(planB, planB.approval, next.rows, [])).toThrow();
  });
});
it('rolls back all journal rows when the final move-in statement fails', async () =>
  rehearsal(async (db) => {
    await stageProduction(db, await input());
    const s = productionStore(db, '2026-12-09');
    expect(
      (
        await s.moveIn({
          operationId: 'invalid',
          expected: 'a',
          current: 'a',
          name: 'Demo',
          label: 'Demo',
          roomId: 'missing',
          start: '2026-12-09',
          monthlyRent: 100,
          bond: 100,
          dueDay: 9,
          bills: [],
        })
      ).status,
    ).toBe('conflict');
    expect((await readRecovery(db)).changes).toEqual([]);
    expect(await db.prepare('SELECT count(*) n FROM tenants').first('n')).toBe(4);
  }));

it('restores a linked move, bond and rent edit twice with durable remapped IDs', async () =>
  rehearsal(async (db) => {
    const f = await input();
    await stageProduction(db, f);
    const store = () => productionStore(db, '2026-12-09');
    const review = { expected: 'x', current: 'x' };
    const changed = await store().applyRentDecision({
      ...review,
      operationId: 'decision',
      change: {
        type: 'One-off',
        chargeId: 'recBill1M12',
        effectiveDate: '2026-12-01',
        tenancyId: 'recLease1',
        previousCents: 70000,
        newCents: 80000,
        reason: 'Demo',
      },
      updates: [{ id: 'recBill1M12', due: '2026-12-01', previousCents: 70000, newCents: 80000 }],
      missing: [],
    });
    expect(changed.status).toBe('committed');
    expect(
      (
        await store().moveOut({
          ...review,
          operationId: 'out',
          tenancyId: 'recLease1',
          endDate: '2026-12-09',
          room: { id: 'recRoom1', status: 'Vacant' },
        })
      ).status,
    ).toBe('committed');
    const moved = await store().moveIn({
      ...review,
      operationId: 'in',
      name: 'Demo',
      roomId: 'recRoom1',
      label: 'New',
      start: '2026-12-10',
      monthlyRent: 900,
      bond: 500,
      dueDay: 10,
      roomStatus: 'Occupied',
      bills: [{ period: '2026-12', dueDate: '2026-12-10', amount: 900 }],
    });
    expect(moved.status).toBe('committed');
    const before = f.data.entries;
    const after = await readRecovery(db);
    const plan = planRecovery(before, before, after, digest(f.data));
    const ids = new Map(
      after.changes.filter((c) => !c.prior).map((c) => [c.record_id, 'recMapped' + c.sequence]),
    );
    expect(() => applyRecovery(plan, 'wrong', before, [], Infinity, ids)).toThrow();
    const first = applyRecovery(plan, plan.approval, before, [], Infinity, ids);
    expect(first.rows.find((e) => e.row.id === 'recBill1M12')?.row.amount_cents).toBe(80000);
    expect(first.rows.find((e) => e.row.kind === 'Bond')?.row.tenancy_id).toBe(ids.get(moved.ids[1]!));
    expect(applyRecovery(plan, plan.approval, first.rows, first.ledger, Infinity, ids).applied).toBe(0);
  }));
