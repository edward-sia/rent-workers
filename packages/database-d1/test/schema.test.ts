import { expect, it } from 'vitest';
import { applyD1Migrations } from 'cloudflare:test';
import { seed } from './seed';
import { db, migrate, migrations, sql } from './local';

it('M01 installs the versioned schema once and preserves records across repeat application', async () => {
  expect(migrations.map((m) => m.name)).toEqual(['0001_rental.sql']);
  await migrate();
  await sql("INSERT INTO tenants(id,name) VALUES('recA','Same'),('recB','Same')").run();
  await migrate();
  expect(await sql('SELECT count(*) FROM tenants').first('count(*)')).toBe(2);
  expect(await sql('SELECT count(*) FROM d1_migrations').first('count(*)')).toBe(1);
  expect((await sql('PRAGMA foreign_key_check').all()).results).toEqual([]);
});

it('M01 rolls back an interrupted upgrade and accepts the corrected migration', async () => {
  await migrate();
  const next = { name: '0002_probe.sql', queries: ['CREATE TABLE probe(x TEXT)'] };
  await expect(
    applyD1Migrations(db, [
      ...migrations,
      { ...next, queries: [...next.queries, 'INSERT INTO absent VALUES(1)'] },
    ]),
  ).rejects.toThrow();
  expect(await sql("SELECT name FROM sqlite_master WHERE name='probe'").first()).toBeNull();
  await applyD1Migrations(db, [...migrations, next]);
  expect(await sql('SELECT count(*) FROM d1_migrations').first('count(*)')).toBe(2);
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
