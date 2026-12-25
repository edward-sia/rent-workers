import { expect, it } from 'vitest';
import { loadRecords } from '../load-records';
import { normalize } from '../rental-records';
import { compareRows } from '../verify-records';
import { checked, day, rehearsal, rentals, stamp } from './rental-fixtures';

const utilities = {
  Gas: '  000123  ',
  Electricity: "Demo's supply",
  Internet: 'Fibre · 東',
  Water: '',
};

it('preserves all four utility strings and distinguishes empty text from an absent value on another property', async () => {
  const rows = rentals();
  Object.assign(rows.Properties[0]!.fields, utilities);
  rows.Properties.push({
    id: 'recSecond',
    createdTime: stamp.toISOString(),
    fields: { Name: 'Second', 'Rental Mode': 'By room', Gas: 'other' },
  });
  const snapshot = await checked(rows);
  await rehearsal(async (db) => {
    await expect(
      loadRecords(db, snapshot, {
        batchSize: 2,
        afterBatch: () => {
          throw Error('pause');
        },
      }),
    ).rejects.toThrow('pause');
    expect((await loadRecords(db, snapshot)).verified).toBe(true);
    expect((await loadRecords(db, snapshot)).inserted).toBe(0);
    expect(
      (await db.prepare('SELECT gas,electricity,internet,water FROM properties ORDER BY id').all()).results,
    ).toEqual([
      { gas: utilities.Gas, electricity: utilities.Electricity, internet: utilities.Internet, water: '' },
      { gas: 'other', electricity: null, internet: null, water: null },
    ]);
    await db
      .prepare(
        "UPDATE properties SET gas='changed',electricity=NULL,internet='changed',water=NULL WHERE id='recHouse'",
      )
      .run();
    const report = await compareRows(db, snapshot, 'sealed');
    expect(report.verified).toBe(false);
    for (const column of ['gas', 'electricity', 'internet', 'water'])
      expect(report.differences['Properties.' + column]).toBe(1);
    expect(JSON.stringify(report)).not.toMatch(/000123|supply|Fibre|recHouse|changed/);
  });
});

it('loads an existing periodless bond and its payment exactly once, without synthesising debt', async () => {
  const rows = rentals();
  rows.Properties[0]!.fields.Water = 'Example Water';
  rows.Charges.push({
    id: 'recHistoricalBond',
    createdTime: stamp.toISOString(),
    fields: { Type: 'Bond', Tenancy: ['recLease1'], Label: 'Bond', 'Due Date': '2026-09-01', Amount: 100 },
  });
  rows.Payments.push({
    id: 'recBondPayment',
    createdTime: stamp.toISOString(),
    fields: {
      Label: 'Paid bond',
      Charge: ['recHistoricalBond'],
      Amount: 100,
      'Paid Date': '2026-09-01',
      Method: 'Cash',
    },
  });
  const snapshot = await checked(rows);
  await rehearsal(async (db) => {
    await loadRecords(db, snapshot);
    expect(await loadRecords(db, snapshot)).toMatchObject({ verified: true, inserted: 0 });
    const rows = await db
      .prepare(
        `SELECT c.id,c.tenancy_id,c.period,c.amount_cents,c.paid_cents,p.id AS payment,p.amount_cents AS received
      FROM charges c LEFT JOIN payments p ON p.charge_id=c.id WHERE c.kind='Bond'`,
      )
      .all();
    expect(rows.results).toEqual([
      {
        id: 'recHistoricalBond',
        tenancy_id: 'recLease1',
        period: null,
        amount_cents: 10000,
        paid_cents: 10000,
        payment: 'recBondPayment',
        received: 10000,
      },
    ]);
  });
});

it.each(['Gas', 'Electricity', 'Internet', 'Water'])('rejects a non-text %s value', async (key) => {
  const rows = rentals();
  rows.Properties[0]!.fields[key] = 123;
  expect(() => normalize(rows, day)).toThrow('type');
});

it('refuses a different rehearsal schema before resuming a partial utility import', async () => {
  const rows = rentals();
  Object.assign(rows.Properties[0]!.fields, utilities);
  const snapshot = await checked(rows);
  await rehearsal(async (db) => {
    await expect(
      loadRecords(db, snapshot, {
        batchSize: 1,
        afterBatch: () => {
          throw Error('pause');
        },
      }),
    ).rejects.toThrow('pause');
    await db.prepare('UPDATE rehearsal SET schema_version=1').run();
    await expect(loadRecords(db, snapshot)).rejects.toThrow('destination state');
    expect(await db.prepare('SELECT cursor FROM rehearsal').first('cursor')).toBe(1);
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
  });
});
