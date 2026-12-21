import { expect, it } from 'vitest';
import { applyD1Migrations } from 'cloudflare:test';
import { seed } from './seed';
import { db, migrate, migrations, sql } from './local';

it('M01 installs the versioned schema once and preserves records across repeat application', async () => {
  expect(migrations.map((m) => m.name)).toEqual(['0001_rental.sql', '0002_property_utilities.sql']);
  await migrate();
  await sql("INSERT INTO tenants(id,name) VALUES('recA','Same'),('recB','Same')").run();
  await migrate();
  expect(await sql('SELECT count(*) FROM tenants').first('count(*)')).toBe(2);
  expect(await sql('SELECT count(*) FROM d1_migrations').first('count(*)')).toBe(2);
  expect((await sql('PRAGMA foreign_key_check').all()).results).toEqual([]);
});

it('M01 rolls back an interrupted upgrade and accepts the corrected migration', async () => {
  await migrate();
  const next = { name: '0003_probe.sql', queries: ['CREATE TABLE probe(x TEXT)'] };
  await expect(
    applyD1Migrations(db, [
      ...migrations,
      { ...next, queries: [...next.queries, 'INSERT INTO absent VALUES(1)'] },
    ]),
  ).rejects.toThrow();
  expect(await sql("SELECT name FROM sqlite_master WHERE name='probe'").first()).toBeNull();
  await applyD1Migrations(db, [...migrations, next]);
  expect(await sql('SELECT count(*) FROM d1_migrations').first('count(*)')).toBe(3);
});

it('D02 D03 D04 D06 D08 preserves historical exceptions and protects links and issued money', async () => {
  await migrate();
  await seed();
  const bill = (type: string, period: string | null, owner: string, cents: number, due = '2026-08-31') =>
    sql(
      'INSERT INTO charges(id,label,kind,period,tenancy_id,amount_cents,due_date) VALUES(?,?,?,?,?,?,?)',
      'rec' + crypto.randomUUID(),
      'Example',
      type,
      period,
      owner,
      cents,
      due,
    ).run();
  await bill('Bond', null, 'recLease1', 30000);
  await bill('Bond', '2026-09', 'recLease1', 30000);
  await bill('Rent', '2026-07', 'recLease1', 30000);
  await expect(bill('Rent', '2026-09', 'recLease1', 70000)).rejects.toThrow();
  await expect(bill('Rent', '2026-01', 'recMissing', 70000)).rejects.toThrow();
  await expect(bill('Rent', '2026-01', 'recLease1', 1.25)).rejects.toThrow();
  await expect(bill('Rent', '2026-01', 'recLease1', 100, '2026-02-30')).rejects.toThrow();
  await expect(sql("DELETE FROM tenancies WHERE id='recLease1'").run()).rejects.toThrow();
  await expect(sql('DELETE FROM payments').run()).rejects.toThrow();
  await expect(sql('DELETE FROM charges').run()).rejects.toThrow();
  await sql("UPDATE rooms SET status='Archived' WHERE id='recRoom1'").run();
  await expect(sql("UPDATE rooms SET code='ex-r1' WHERE id='recRoom2'").run()).rejects.toThrow();
  expect((await sql('PRAGMA foreign_key_check').all()).results).toEqual([]);
});

it('never allows a manually edited payment rollup to disagree with the receipts', async () => {
  await migrate();
  await seed();
  await expect(sql("UPDATE charges SET paid_cents=1 WHERE id='recBill1M12'").run()).rejects.toThrow();
  await expect(
    sql("UPDATE charges SET tenancy_id='recLease2' WHERE id='recBill1M9'").run(),
  ).rejects.toThrow();
  expect(await sql("SELECT paid_cents FROM charges WHERE id='recBill1M9'").first('paid_cents')).toBe(70000);
});

it('D01 cannot silently transfer a receipt to a different renter with an identical name', async () => {
  await migrate();
  await seed();
  await sql("UPDATE tenants SET name='Demo'").run();
  for (const id of ['recPerson2', null]) {
    await expect(sql("UPDATE tenancies SET tenant_id=? WHERE id='recLease1'", id).run()).rejects.toThrow();
  }
  const owner = await sql(`SELECT tenant_id FROM payments p JOIN charges c ON p.charge_id=c.id
    JOIN tenancies t ON c.tenancy_id=t.id WHERE p.id='recReceipt1'`).first('tenant_id');
  expect(owner).toBe('recPerson1');
});

it('upgrades existing properties without changing a bond or its linked payment', async () => {
  await applyD1Migrations(db, migrations.slice(0, 1));
  await seed();
  await sql(
    "INSERT INTO charges(id,tenancy_id,label,kind,amount_cents) VALUES('recBond','recLease1','Bond','Bond',30000)",
  ).run();
  await sql(
    "INSERT INTO payments(id,charge_id,label,amount_cents) VALUES('recPaid','recBond','Receipt',30000)",
  ).run();
  const history = () =>
    sql(
      "SELECT * FROM charges JOIN payments ON payments.charge_id=charges.id WHERE charges.id='recBond'",
    ).all();
  const before = (await history()).results;
  expect(before).toHaveLength(1);
  await migrate();
  expect(await sql('SELECT version FROM rental_meta').first('version')).toBe(2);
  expect(await sql('SELECT name,gas,electricity,internet,water FROM properties').first()).toEqual({
    name: 'Example House',
    gas: null,
    electricity: null,
    internet: null,
    water: null,
  });
  await sql("UPDATE properties SET gas='Meter 002'").run();
  await migrate();
  expect(await sql('SELECT gas FROM properties').first('gas')).toBe('Meter 002');
  expect((await history()).results).toEqual(before);
});
