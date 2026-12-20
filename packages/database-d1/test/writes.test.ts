import { beforeEach, expect, it, vi } from 'vitest';
import { previewGeneration } from '@rent/database';
import { createD1Store } from '../src';
import { db, migrate, sql, today } from './local';
import { seed } from './seed';

const store = () => createD1Store(db, today);
const review = { operationId: 'op1', expected: 'reviewed', current: 'reviewed' };
const receipt = {
  ...review,
  chargeId: 'recBill1M12',
  amountCents: 29999,
  paidDate: today,
  method: 'Cash',
  label: "Demo's payment",
  notes: 'Demo',
  expectedBalanceCents: 70000,
};
const count = async (table: string) => sql('SELECT COUNT(*) AS n FROM ' + table).first<number>('n');
beforeEach(async () => {
  await migrate();
  await seed();
});

it('C01 C02 C06 commits one receipt across concurrent taps and an ambiguous replay', async () => {
  const results = await Promise.all([store().recordPayment(receipt), store().recordPayment(receipt)]);
  const saved = results.find((x) => x.status === 'committed')!;
  expect(saved.ids[0]).toMatch(/^rec[A-Za-z0-9]+$/);
  expect(saved.amounts).toEqual([{ id: saved.ids[0], cents: 29999 }]);
  expect(await store().recordPayment(receipt)).toEqual(saved);
  expect((await store().recordPayment({ ...receipt, amountCents: 10 })).status).toBe('conflict');
  expect(await count('payments')).toBe(5);
  expect((await store().getCharge(receipt.chargeId))?.Balance).toBe(400.01);
  expect((await store().listPaymentTenancies(today)).find((t) => t.id === 'recLease1')?.fields.Balance).toBe(
    1800.01,
  );
});

it('C04 M06 two independent reviews cannot spend the same balance', async () => {
  const a = store(),
    b = store();
  await Promise.all([
    a.reviewPayment(receipt.chargeId, 'recLease1'),
    b.reviewPayment(receipt.chargeId, 'recLease1'),
  ]);
  const results = await Promise.all([
    a.recordPayment(receipt),
    b.recordPayment({ ...receipt, operationId: 'op2' }),
  ]);
  expect(results.map((x) => x.status).sort()).toEqual(['committed', 'conflict']);
  expect(await count('payments')).toBe(5);
});

it('C05 rolls back earlier move-in steps if a later bill repeats a period', async () => {
  const bill = { period: '2026-12', dueDate: today, amount: 900 };
  await sql("UPDATE tenancies SET end_date='2026-12-08' WHERE id='recLease1'").run();
  const result = await store().moveIn({
    ...review,
    name: 'Demo',
    roomId: 'recRoom1',
    label: 'Demo lease',
    monthlyRent: 900,
    start: today,
    dueDay: 9,
    bills: [bill, bill],
    roomStatus: 'Occupied',
    bond: 500,
  });
  expect(result.status).toBe('conflict');
  expect(result.ids).toEqual([]);
  expect(await count('tenants')).toBe(4);
  expect(await count('tenancies')).toBe(4);
  expect(await count('charges')).toBe(15);
  expect(await count('operations')).toBe(0);
});

it('M06 a zero-row second update rolls back the first bill and rent history', async () => {
  const result = await store().applyRentDecision({
    ...review,
    change: {
      type: 'Ongoing',
      effectiveDate: '2026-12-01',
      tenancyId: 'recLease1',
      previousCents: 70000,
      newCents: 80000,
    },
    updates: ['recBill1M12', 'recAbsent'].map((id) => ({
      id,
      due: '2026-12-01',
      previousCents: 70000,
      newCents: 80000,
    })),
    missing: [],
  });
  expect(result.status).toBe('conflict');
  expect(await count('rent_changes')).toBe(0);
  expect((await store().getCharge('recBill1M12'))?.Amount).toBe(700);
  expect(await count('operations')).toBe(0);
});

it('C03 C07 issues exactly one rent per tenancy when previews overlap for the same rental period', async () => {
  const a = store(),
    b = store();
  const scheduled = new Date('2026-12-15T00:00:00Z');
  const [left, right] = await Promise.all([previewGeneration(a, scheduled), previewGeneration(b, scheduled)]);
  await Promise.all([a.generateRents(left.bills), b.generateRents(right.bills)]);
  expect(await count('charges')).toBe(18);
  expect((await previewGeneration(store(), scheduled)).bills).toEqual([]);
});

it('C08 refuses uninitialised or incompatible storage without exposing provider details', async () => {
  await sql('UPDATE rental_meta SET version=99').run();
  await expect(store().getCharge('recBill1M12')).rejects.toThrow('Rental database unavailable');
  expect((await store().recordPayment(receipt)).status).toBe('unknown');
  expect(await count('payments')).toBe(4);
});

it('C06 reconciles a lost batch response from its journal without submitting another batch', async () => {
  const commit = db.batch.bind(db);
  const batch = vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
    await commit(statements);
    throw Error('lost response with private information');
  });
  try {
    const paid = await store().recordPayment(receipt);
    expect(paid.status).toBe('committed');
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await count('payments')).toBe(5);
  } finally {
    batch.mockRestore();
  }
});

it('M06 D04 rejects payment and linkage changes after review without touching unrelated leases', async () => {
  await sql("INSERT INTO tenancies(id,label,tenant_id) VALUES('recNew','New','recPerson1')").run();
  await sql(
    "INSERT INTO charges(id,tenancy_id,label,amount_cents) VALUES('recNewBill','recNew','Demo',70000)",
  ).run();
  const prior = store();
  await prior.reviewPayment('recNewBill', 'recNew');
  await sql("UPDATE tenancies SET tenant_id='recPerson2' WHERE id='recNew'").run();
  expect((await prior.recordPayment({ ...receipt, chargeId: 'recNewBill' })).status).toBe('conflict');
  expect(await count('payments')).toBe(4);
});

it('C03 invalid or missing tenancies do not prevent a valid independent bill', async () => {
  const s = store();
  const { bills } = await previewGeneration(s, new Date('2026-12-15T00:00:00Z'));
  const results = await s.generateRents([
    bills[0]!,
    { ...bills[1]!, amountCents: -1 },
    { ...bills[2]!, tenancyId: 'recMissing' },
  ]);
  expect(results.map((r) => r.status)).toEqual(['committed', 'conflict', 'conflict']);
  expect(await count('charges')).toBe(16);
});

it('M06 rejects stale pricing for just the changed tenancy during generation', async () => {
  const s = store();
  const plan = await previewGeneration(s, new Date('2026-12-15T00:00:00Z'));
  await sql("UPDATE tenancies SET monthly_cents=80000 WHERE id='recLease2'").run();
  const decisions = await s.generateRents(plan.bills);
  expect(decisions.map((x) => x.status)).toEqual(['committed', 'conflict', 'committed']);
  expect(await count('charges')).toBe(17);
});

it('M06 rejects a one-off decision without its actual target update', async () => {
  const result = await store().applyRentDecision({
    ...review,
    change: {
      tenancyId: 'recLease1',
      type: 'One-off',
      chargeId: 'recBill1M12',
      effectiveDate: '2026-12-01',
      reason: 'Demo',
      previousCents: 70000,
      newCents: 65000,
    },
    updates: [],
    missing: [],
  });
  expect(result.status).toBe('conflict');
  expect(await count('rent_changes')).toBe(0);
});

it('rejects a stale room price and a receipt in fractional cents', async () => {
  const s = store();
  await s.readPortfolio(today).rooms();
  await sql("UPDATE rooms SET default_cents=85000 WHERE id='recRoom1'").run();
  const result = await s.saveRoom({
    ...review,
    kind: 'editRoom',
    id: 'recRoom1',
    propertyId: 'recHouse',
    patch: { rentCents: 60000 },
  });
  expect(result.status).toBe('conflict');
  expect((await store().recordPayment({ ...receipt, amountCents: 1.1 })).status).toBe('conflict');
  expect(await count('payments')).toBe(4);
});

it.each([1, 2, 3, 4, 5, 6, 7, 8])(
  'C05 undoes a maximum move-in after business write %i, then allows one complete save',
  async (boundary) => {
    await sql("INSERT INTO rooms(id,code,status) VALUES('recNewRoom','NEW','Vacant')").run();
    const input = {
      ...review,
      name: 'Demo',
      roomId: 'recNewRoom',
      label: 'NEW Demo',
      monthlyRent: 900,
      start: '2026-10-20',
      dueDay: 20,
      roomStatus: 'Occupied' as const,
      bond: 500,
      bills: ['2026-10', '2026-11', '2026-12', '2027-01'].map((period) => ({
        period,
        dueDate: period + '-20',
        amount: 900,
      })),
    };
    const commit = db.batch.bind(db);
    const fault = vi.spyOn(db, 'batch').mockImplementationOnce((statements) => {
      // Initial revision check and claim, then alternating writes and row-count checks.
      const offset = 2 + boundary * 2;
      const interrupted = [...statements];
      interrupted.splice(offset, 0, sql('INSERT INTO write_guard VALUES(0)'));
      return commit(interrupted);
    });
    try {
      expect((await store().moveIn(input)).status).toBe('conflict');
      expect(fault).toHaveBeenCalledTimes(1);
    } finally {
      fault.mockRestore();
    }
    expect(await count('operations')).toBe(0);
    expect(await count('tenants')).toBe(4);
    expect(await count('tenancies')).toBe(4);
    expect(await count('charges')).toBe(15);
    expect(await sql("SELECT status FROM rooms WHERE id='recNewRoom'").first('status')).toBe('Vacant');
    const result = await store().moveIn(input);
    expect(result.ids).toHaveLength(8);
    expect(await store().moveIn(input)).toEqual(result);
    expect(await count('tenants')).toBe(5);
    expect(await count('tenancies')).toBe(5);
    expect(await count('charges')).toBe(20);
  },
);
