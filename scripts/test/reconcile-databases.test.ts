import { expect, it } from 'vitest';
import { capture, stagingBase, validateSnapshot } from '../export-rental-data';
import { importSnapshot } from '../import-d1';
import { matchTrialIds, compareTrials, reconcile, recoverReceipt } from '../reconcile-databases';
import { source, stamp, rehearsal } from './rental-fixtures';

it.each([
  ['bill label', "UPDATE charges SET label='wrong' WHERE id='recBill1M9'"],
  ['one cent', "UPDATE charges SET amount_cents=69999 WHERE id='recBill1M12'"],
  ['timestamp', "UPDATE rooms SET created_at='2000-01-01T00:00:00.000Z'"],
  ['private text', "UPDATE tenants SET notes='private note' WHERE id='recPerson1'"],
  ['link', "UPDATE rooms SET property_id=NULL WHERE id='recRoom1'"],
] as const)('M04 detects %s without logging values', async (_name, change) => {
  await rehearsal(async (db) => {
    const bundle = await capture(stagingBase, source().read, stamp);
    await importSnapshot(db, bundle, { now: stamp });
    await db.prepare(change).run();
    const result = await reconcile(db, bundle, stamp);
    expect(result.verified).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/private note|recPerson|Resident/);
  });
});

it('M05 blocks a source formula discrepancy before writing', async () => {
  const bundle = await capture(stagingBase, source('formula').read, stamp);
  await rehearsal(async (db) => {
    await expect(importSnapshot(db, bundle, { now: stamp })).rejects.toThrow('formula');
    expect(await db.prepare("SELECT name FROM sqlite_schema WHERE name='properties'").first()).toBeNull();
  });
});

it('M04 detects swapped owners for two identical receipts even when both lease totals still match', async () => {
  await rehearsal(async (db) => {
    const normal = await capture(stagingBase, source().read, stamp);
    const swapped = await capture(stagingBase, source('swapped').read, stamp);
    await importSnapshot(db, swapped, { now: stamp });
    const diff = await reconcile(db, normal, stamp);
    expect(diff.verified).toBe(false);
    expect(diff.differences['Payments.charge_id']).toBe(2);
    expect(diff.differences.summary).toBeUndefined();
  });
});

it('M04 rejects non-bijective trial mappings and preserves notes and original timestamps', async () => {
  const bundle = await capture(stagingBase, source().read, stamp);
  const initial = validateSnapshot(bundle, stamp);
  const extra = {
    name: 'Payments' as const,
    row: {
      id: 'recTrial',
      created_at: stamp.toISOString(),
      notes: 'Written by the operator',
      charge_id: 'recBill1M12',
    },
  };
  const pair = { table: 'Payments' as const, target: 'recTrial', source: 'recPeer' };
  expect(() => matchTrialIds([extra], [pair, pair], initial)).toThrow('mapping');
  expect(() => matchTrialIds([extra], [{ ...pair, source: 'recReceipt1' }], initial)).toThrow('mapping');
  expect(matchTrialIds([extra], [pair], initial)[0]!.row).toEqual({ ...extra.row, id: 'recPeer' });
});

it('M08 restores an independent snapshot and applies one D1-only receipt to a disposable copy twice', async () => {
  const started = performance.now();
  const original = await capture(stagingBase, source().read, stamp);
  const untouched = structuredClone(original);
  await rehearsal(async (db) => {
    await importSnapshot(db, original, { now: stamp });
    await db
      .prepare(
        `INSERT INTO payments(id,label,charge_id,amount_cents,paid_date,notes)
      VALUES('recTrial','Trial receipt','recBill1M12',29999,'2026-12-09','Unchanged note')`,
      )
      .run();
    const copy = validateSnapshot(original, stamp);
    const first = await recoverReceipt(db, original, copy, 'recTrial', stamp);
    const again = await recoverReceipt(db, original, first, 'recTrial', stamp);
    expect(again).toEqual(first);
    expect(again.filter((x) => x.name === 'Payments')).toHaveLength(5);
    expect(again.find((x) => x.row.id === 'recTrial')?.row.notes).toBe('Unchanged note');
    expect(
      await db
        .prepare("SELECT amount_cents-paid_cents AS owed FROM charges WHERE id='recBill1M12'")
        .first('owed'),
    ).toBe(40001);
    expect(original).toEqual(untouched);
    console.info('M08 disposable recovery elapsed ms', Math.round(performance.now() - started));
  });
});

it('M05 covers paid, partial, due, overdue and a linked historical bond without importing a rollup', async () => {
  const bundle = await capture(stagingBase, source('states').read, stamp);
  await rehearsal(async (db) => {
    const result = await importSnapshot(db, bundle, { now: stamp });
    expect(result.verified).toBe(true);
    expect(
      await db.prepare("SELECT paid_cents FROM charges WHERE id='recBill1M12'").first('paid_cents'),
    ).toBe(1500);
  });
});

it('M04 compares separate trial IDs and system creation times without masking edited notes', async () => {
  const sourceData = await capture(stagingBase, source().read, stamp);
  const initial = validateSnapshot(sourceData, stamp);
  const trial = {
    name: 'Payments' as const,
    row: {
      id: 'recA',
      created_at: stamp.toISOString(),
      notes: 'original',
      charge_id: 'recBill1M12',
      amount_cents: 100,
    },
  };
  const other = { ...trial, row: { ...trial.row, id: 'recB', created_at: '2026-12-09T02:00:00Z' } };
  const pairs = [{ table: 'Payments' as const, target: 'recB', source: 'recA' }];
  const compare = () => compareTrials(initial, [...initial, trial], [...initial, other], pairs);
  expect(compare().verified).toBe(true);
  other.row.notes = 'original plus a change';
  expect(compare().verified).toBe(false);
  expect(() => compareTrials(initial, [...initial, trial], [...initial, other], [])).toThrow('mapping');
});
