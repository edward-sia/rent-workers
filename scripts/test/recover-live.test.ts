import { expect, it } from 'vitest';
import { input } from './production-fixture';
import { rehearsal } from './rental-fixtures';
import { stageProduction } from '../live-migration';
import { readRecovery, planRecovery, applyRecovery, checkpoint, restoreCheckpoint } from '../recover-live';
import { productionStore } from '@rent/database-d1';
import { previewGeneration } from '@rent/database';
import { randomBytes } from 'node:crypto';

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
    } as D1Database;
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
    const before = f.data.entries;
    const planB = planRecovery(before, before, after);
    expect(planB.changes).toHaveLength(5);
    const run = applyRecovery(planB, before, [], 2);
    expect(run.applied).toBe(2);
    const next = applyRecovery(planB, run.rows, run.ledger);
    expect(next.applied).toBe(3);
    expect(applyRecovery(planB, next.rows, next.ledger).applied).toBe(0);
    expect(next.rows.find((e) => e.name === 'Properties')!.row.name).toBe('Revised');
    const mismatch = structuredClone(before);
    mismatch[0]!.row.name = 'unrelated';
    expect(() => planRecovery(before, mismatch, after)).toThrow();
    expect(() => planRecovery(before, before, { ...after, changes: after.changes.slice(1) })).toThrow();
    expect(() => applyRecovery(planB, next.rows, [])).toThrow();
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
