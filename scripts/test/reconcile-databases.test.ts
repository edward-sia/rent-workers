import { calculate } from '../rental-checks';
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

it('never certifies a quarantined database or a different manifest even with identical business rows', async () => {
  await rehearsal(async (db) => {
    const original = await capture(stagingBase, source().read, stamp);
    await expect(
      importSnapshot(db, original, {
        now: stamp,
        afterBatch: () => {
          throw Error('paused');
        },
      }),
    ).rejects.toThrow('paused');
    expect((await reconcile(db, original, stamp)).verified).toBe(false);
    await importSnapshot(db, original, { now: stamp });
    const later = new Date(stamp.getTime() + 1);
    const other = await capture(stagingBase, source().read, later);
    expect((await reconcile(db, other, later)).verified).toBe(false);
  });
});

it.each(['swapped', 'unrelated'] as const)(
  'M08 refuses a second unapproved difference (%s)',
  async (issue) => {
    await rehearsal(async (db) => {
      const original = await capture(stagingBase, source().read, stamp);
      const target = await capture(stagingBase, source(issue).read, stamp);
      await importSnapshot(db, target, { now: stamp });
      await db
        .prepare(
          "INSERT INTO payments(id,label,charge_id,amount_cents) VALUES('recTrial','Demo','recBill1M12',1000)",
        )
        .run();
      if (issue === 'unrelated')
        await db
          .prepare(
            "INSERT INTO payments(id,label,charge_id,amount_cents) VALUES('recOther','Demo','recBill2M12',1000)",
          )
          .run();
      await expect(
        recoverReceipt(db, original, validateSnapshot(original, stamp), 'recTrial', stamp),
      ).rejects.toThrow();
    });
  },
);

it('uses UTC for the billing month and Melbourne for occupancy and grouped reminders', async () => {
  const snap = await capture(stagingBase, source().read, stamp);
  const entries = validateSnapshot(snap, stamp);
  const first = entries.find((e) => e.row.id === 'recLease1')!;
  first.row.label = 'ZZZ';
  const result = await calculate(entries, '2027-01-01', '2026-12-31T14:00:00.000Z');
  expect(result.preview.period).toBe('2027-01');
  expect(result.occupancy.find((r) => r.id === 'recRoom1')?.status).toBe('Occupied');
  expect(result.groups.now.map((x) => x.id)).toEqual(['recLease4', 'recLease2', 'recLease3', 'recLease1']);
});

it('refuses a shared change to a historical timestamp across both trials', async () => {
  const snap = await capture(stagingBase, source().read, stamp);
  const original = validateSnapshot(snap, stamp);
  const altered = structuredClone(original);
  altered[0]!.row.created_at = '2001-01-01T00:00:00.000Z';
  expect(() => compareTrials(original, altered, altered, [])).toThrow('historical timestamp');
});

it('M03 will not verify or resume a target missing a receipt trigger', async () => {
  await rehearsal(async (db) => {
    const bundle = await capture(stagingBase, source().read, stamp);
    await importSnapshot(db, bundle, { now: stamp });
    await db.prepare('DROP TRIGGER receipt_total').run();
    expect((await reconcile(db, bundle, stamp)).verified).toBe(false);
    await expect(importSnapshot(db, bundle, { now: stamp })).rejects.toThrow('destination');
  });
});

it('M05 retains credit, blank rollups and a restored decision on a past cross-month bill set', async () => {
  const api = source();
  const r = api.rows;
  r.Payments[0]!.fields.Amount = 701;
  Object.assign(r.Charges[0]!.fields, { 'Amount Paid': 701, Balance: -1 });
  Object.assign(r.Tenancies[0]!.fields, { 'Total Paid': 701, Balance: 2099 });
  delete r.Charges[1]!.fields['Amount Paid'];
  r.Charges[1]!.fields.Period = '2026-08';
  for (const [i, type] of ['One-off', 'Restore'].entries()) {
    const id = 'recAdjustment' + i;
    r['Rent Changes'].push({
      id,
      createdTime: new Date(stamp.getTime() - 3000 + i * 1000).toISOString(),
      fields: {
        Tenancy: ['recLease1'],
        Charge: ['recBill1M12'],
        Type: type,
        'Effective Date': '2026-12-01',
        'Previous Amount': i ? 600 : 700,
        'New Amount': i ? 700 : 600,
        Reason: 'Test',
      },
    });
    (r.Tenancies[0]!.fields['Rent Changes'] as string[]).push(id);
    (r.Charges[3]!.fields['Rent Changes'] as string[]).push(id);
  }
  const bundle = await capture(stagingBase, api.read, stamp);
  await rehearsal(async (db) => {
    expect((await importSnapshot(db, bundle, { now: stamp })).verified).toBe(true);
    expect(await db.prepare("SELECT paid_cents FROM charges WHERE id='recBill1M9'").first('paid_cents')).toBe(
      70100,
    );
  });
});
