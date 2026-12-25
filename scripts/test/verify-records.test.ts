import { expect, it } from 'vitest';
import { loadRecords } from '../load-records';
import { calculate } from '../rental-checks';
import { compareRows, compareTrials, matchTrialIds } from '../verify-records';
import { checked, rehearsal, rentals, stamp, swapReceipts } from './rental-fixtures';

it.each([
  ['bill label', "UPDATE charges SET label='wrong' WHERE id='recBill1M9'"],
  ['one cent', "UPDATE charges SET amount_cents=69999 WHERE id='recBill1M12'"],
  ['timestamp', "UPDATE rooms SET created_at='2000-01-01T00:00:00.000Z'"],
  ['private text', "UPDATE tenants SET notes='private note' WHERE id='recPerson1'"],
  ['link', "UPDATE rooms SET property_id=NULL WHERE id='recRoom1'"],
] as const)('M04 detects %s without logging values', async (_name, change) => {
  await rehearsal(async (db) => {
    const bundle = await checked();
    await loadRecords(db, bundle);
    await db.prepare(change).run();
    const result = await compareRows(db, bundle, 'sealed');
    expect(result.verified).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/private note|recPerson|Resident/);
  });
});

it('M04 detects swapped owners for two identical receipts even when both lease totals still match', async () => {
  await rehearsal(async (db) => {
    const normal = await checked();
    const swapped = await checked(swapReceipts(rentals()));
    await loadRecords(db, swapped);
    const diff = await compareRows(db, normal, 'sealed');
    expect(diff.verified).toBe(false);
    expect(diff.differences['Payments.charge_id']).toBe(2);
    expect(diff.differences.summary).toBeUndefined();
  });
});

it('M04 rejects non-bijective trial mappings and preserves notes and original timestamps', async () => {
  const { entries: initial } = await checked();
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

it('M05 totals paid, partial, due, overdue and historical bond bills in exact cents', async () => {
  const rows = rentals();
  const bill = (id: string) => rows.Charges.find((x) => x.id === id)!.fields;
  const createdTime = stamp.toISOString();
  rows.Payments.push({
    id: 'recPartial',
    createdTime,
    fields: { Label: 'Partial', Charge: ['recBill1M12'], Amount: 15, 'Paid Date': '2026-12-09' },
  });
  bill('recBill1M12')['Due Date'] = '2026-12-09';
  bill('recBill2M12')['Due Date'] = '2026-12-10';
  rows.Charges.push({
    id: 'recHistoricalBond',
    createdTime,
    fields: {
      Type: 'Bond',
      Period: '2026-09',
      Tenancy: ['recLease1'],
      Label: 'Bond',
      'Due Date': '2026-09-01',
      Amount: 100,
    },
  });
  const bundle = await checked(rows);
  expect(bundle.expected.leases.get('recLease1')).toEqual({ billed: 290000, paid: 71500 });
  const owed = (id: string) => bundle.expected.reminders.find((r) => r.id === id);
  expect(owed('recBill1M9')).toBeUndefined();
  expect(owed('recBill1M12')).toMatchObject({ cents: 68500, section: 'soon' });
  expect(owed('recBill2M12')).toMatchObject({ cents: 70000, section: 'soon' });
  expect(owed('recHistoricalBond')).toMatchObject({ cents: 10000, section: 'now' });
  await rehearsal(async (db) => {
    expect((await loadRecords(db, bundle)).verified).toBe(true);
    expect(
      await db.prepare("SELECT paid_cents FROM charges WHERE id='recBill1M12'").first('paid_cents'),
    ).toBe(1500);
  });
});

it('M04 compares separate trial IDs and system creation times without masking edited notes', async () => {
  const { entries: initial } = await checked();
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
    const original = await checked();
    await expect(
      loadRecords(db, original, {
        afterBatch: () => {
          throw Error('paused');
        },
      }),
    ).rejects.toThrow('paused');
    expect((await compareRows(db, original, 'sealed')).verified).toBe(false);
    await loadRecords(db, original);
    const later = new Date(stamp.getTime() + 1);
    const other = await checked(rentals(), later);
    expect((await compareRows(db, other, 'sealed')).verified).toBe(false);
  });
});

it('uses UTC for the billing month and Melbourne for occupancy and grouped reminders', async () => {
  const { entries } = await checked();
  const first = entries.find((e) => e.row.id === 'recLease1')!;
  first.row.label = 'ZZZ';
  const result = await calculate(entries, '2027-01-01', '2026-12-31T14:00:00.000Z');
  expect(result.preview.period).toBe('2027-01');
  expect(result.occupancy.find((r) => r.id === 'recRoom1')?.status).toBe('Occupied');
  expect(result.groups.now.map((x) => x.id)).toEqual(['recLease4', 'recLease2', 'recLease3', 'recLease1']);
});

it('refuses a shared change to a historical timestamp across both trials', async () => {
  const { entries: original } = await checked();
  const altered = structuredClone(original);
  altered[0]!.row.created_at = '2001-01-01T00:00:00.000Z';
  expect(() => compareTrials(original, altered, altered, [])).toThrow('historical timestamp');
});

it('M03 will not verify or resume a target missing a receipt trigger', async () => {
  await rehearsal(async (db) => {
    const bundle = await checked();
    await loadRecords(db, bundle);
    await db.prepare('DROP TRIGGER receipt_total').run();
    expect((await compareRows(db, bundle, 'sealed')).verified).toBe(false);
    await expect(loadRecords(db, bundle)).rejects.toThrow('destination');
  });
});

it('M05 retains credit and a restored decision on a past cross-month bill set', async () => {
  const rows = rentals();
  rows.Payments[0]!.fields.Amount = 701;
  rows.Charges[1]!.fields.Period = '2026-08';
  for (const [i, type] of ['One-off', 'Restore'].entries()) {
    const id = 'recAdjustment' + i;
    rows['Rent Changes'].push({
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
  }
  const bundle = await checked(rows);
  await rehearsal(async (db) => {
    expect((await loadRecords(db, bundle)).verified).toBe(true);
    expect(await db.prepare("SELECT paid_cents FROM charges WHERE id='recBill1M9'").first('paid_cents')).toBe(
      70100,
    );
  });
});
