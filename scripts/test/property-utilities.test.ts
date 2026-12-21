import { expect, it } from 'vitest';
import { capture, stagingBase, validateSnapshot } from '../export-rental-data';
import { importSnapshot } from '../import-d1';
import { reconcile } from '../reconcile-databases';
import { rehearsal, source, stamp } from './rental-fixtures';

const utilities = {
  Gas: '  000123  ',
  Electricity: "Demo's supply",
  Internet: 'Fibre · 東',
  Water: '',
};

it('preserves all four utility strings and distinguishes empty text from an absent value on another property', async () => {
  const api = source();
  Object.assign(api.rows.Properties[0]!.fields, utilities);
  api.rows.Properties.push({
    id: 'recSecond',
    createdTime: stamp.toISOString(),
    fields: { Name: 'Second', 'Rental Mode': 'By room', Gas: 'other' },
  });
  const snapshot = await capture(stagingBase, api.read, stamp);
  await rehearsal(async (db) => {
    await expect(
      importSnapshot(db, snapshot, {
        now: stamp,
        batchSize: 2,
        afterBatch: () => {
          throw Error('pause');
        },
      }),
    ).rejects.toThrow('pause');
    expect((await importSnapshot(db, snapshot, { now: stamp })).verified).toBe(true);
    expect((await importSnapshot(db, snapshot, { now: stamp })).inserted).toBe(0);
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
    const report = await reconcile(db, snapshot, stamp);
    expect(report.verified).toBe(false);
    for (const column of ['gas', 'electricity', 'internet', 'water'])
      expect(report.differences['Properties.' + column]).toBe(1);
    expect(JSON.stringify(report)).not.toMatch(/000123|supply|Fibre|recHouse|changed/);
  });
});

it('imports an existing periodless bond and its payment exactly once, without synthesising debt', async () => {
  const api = source('states');
  api.rows.Properties[0]!.fields.Water = 'Example Water';
  const lease = api.rows.Tenancies[0]!.fields;
  lease.Bond = 900;
  api.rows.Tenancies[1]!.fields.Bond = 500;
  const bill = api.rows.Charges.find((x) => x.id === 'recHistoricalBond')!;
  delete bill.fields.Period;
  Object.assign(bill.fields, {
    Payments: ['recBondPayment'],
    'Amount Paid': 100,
    Balance: 0,
    Status: 'Paid',
    Health: '🟢',
    'Days Overdue': 0,
  });
  api.rows.Payments.push({
    id: 'recBondPayment',
    createdTime: stamp.toISOString(),
    fields: { Label: 'Paid bond', Charge: [bill.id], Amount: 100, 'Paid Date': '2026-09-01', Method: 'Cash' },
  });
  Object.assign(lease, { 'Total Paid': 815, Balance: 2085, 'Days Overdue': 69 });
  const snapshot = await capture(stagingBase, api.read, stamp);
  await rehearsal(async (db) => {
    await importSnapshot(db, snapshot, { now: stamp });
    expect(await importSnapshot(db, snapshot, { now: stamp })).toMatchObject({ verified: true, inserted: 0 });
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
  const api = source();
  api.rows.Properties[0]!.fields[key] = 123;
  const snapshot = await capture(stagingBase, api.read, stamp);
  expect(() => validateSnapshot(snapshot, stamp)).toThrow('type');
});

it.each([
  ['Properties', 'Council'],
  ['Properties', 'Max Residents'],
  ['Properties', 'Status'],
  ['Tenants', 'Phone'],
  ['Tenants', 'Emergency Contact'],
  ['Tenants', 'Languages'],
  ['Tenants', 'ID_Documents'],
  ['Rooms', 'Notes'],
  ['Tenancies', 'Bond'],
  ['Tenancies', 'Notes'],
  ['Charges', 'Notes'],
  ['Payments', 'Receipt'],
  ['Payments', 'Incoming_Transactions'],
] as const)('leaves %s.%s only in Airtable without blocking supported records', async (table, key) => {
  const api = source();
  const value = key === 'Bond' ? 900 : 'deferred';
  api.rows[table][0]!.fields[key] = value;
  const snapshot = await capture(stagingBase, api.read, stamp);
  expect(api.rows[table][0]!.fields[key]).toEqual(value);
  expect(snapshot.records[table].every((r) => !Object.hasOwn(r.fields, key))).toBe(true);
  expect(snapshot.schema.find((t) => t.name === table)!.fields.some((f) => f.name === key)).toBe(false);
  expect(validateSnapshot(snapshot, stamp)).toHaveLength(32);
});

it('rejects utility metadata drift even when no property has a value', async () => {
  const api = source();
  await expect(
    capture(
      stagingBase,
      async (path) => {
        const response = await api.read(path);
        if ('tables' in response)
          response
            .tables!.find((t) => t.name === 'Properties')!
            .fields.find((f) => f.name === 'Water')!.type = 'singleSelect';
        return response;
      },
      stamp,
    ),
  ).rejects.toThrow('schema');
});

it('refuses a different rehearsal schema before resuming a partial utility import', async () => {
  const api = source();
  Object.assign(api.rows.Properties[0]!.fields, utilities);
  const snapshot = await capture(stagingBase, api.read, stamp);
  await rehearsal(async (db) => {
    await expect(
      importSnapshot(db, snapshot, {
        now: stamp,
        batchSize: 1,
        afterBatch: () => {
          throw Error('pause');
        },
      }),
    ).rejects.toThrow('pause');
    await db.prepare('UPDATE rehearsal SET schema_version=1').run();
    await expect(importSnapshot(db, snapshot, { now: stamp })).rejects.toThrow('destination state');
    expect(await db.prepare('SELECT cursor FROM rehearsal').first('cursor')).toBe(1);
    expect(await db.prepare('SELECT version FROM rental_meta').first('version')).toBe(0);
  });
});
