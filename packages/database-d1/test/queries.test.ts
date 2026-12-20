import { sharedContract } from '../../database/test/shared-contract';
import { beforeEach, expect, it } from 'vitest';
import { previewGeneration } from '@rent/database';
import { createD1Store } from '../src';
import { db, migrate, sql, today } from './local';
import { seed } from './seed';

beforeEach(async () => {
  await migrate();
  await seed();
});

it('reads the same linked leases, labels and receipts as the Airtable walkthrough', async () => {
  const store = createD1Store(db, today);
  const p = store.readPortfolio(today);
  expect(await p.rooms()).toHaveLength(3);
  expect(await p.payments()).toHaveLength(4);
  expect(await store.findTenants('resident 2')).toEqual(['recPerson2']);
  expect((await store.getPaymentTenancy('recLease2'))?.Tenant).toEqual(['recPerson2']);
  expect(await store.getTenantName('recPerson2')).toBe('Resident 2');
  const review = await store.reviewPayment('recBill2M12', 'recLease2');
  expect(review.charge).toMatchObject({ Tenancy: ['recLease2'], Balance: 700 });
  expect(review.tenancy?.Tenant).toEqual(['recPerson2']);
  const picker = await store.listPaymentTenancies(today);
  expect(picker).toHaveLength(4);
  // The fourth lease ended in March but still has two unpaid historical bills.
  expect(picker.find((t) => t.id === 'recLease4')?.fields.Balance).toBe(1400);
  expect(await store.listOutstanding({ purpose: 'pay', today, tenancyId: 'recLease2' })).toHaveLength(3);
  expect(await store.listMoveOutCharges('2026-09-30', 'recLease2')).toHaveLength(3);
  const plan = await previewGeneration(store, new Date('2026-12-15T00:00:00Z'));
  expect(plan.bills).toHaveLength(3);
  expect(plan.bills[0]).toMatchObject({ amountCents: 70000, tenancyId: 'recLease1', period: '2027-01' });
  expect(await p.charges()).toHaveLength(15);
});

it('D01 D05 D07 supports duplicate names and preserves dates and labels', async () => {
  const label = "D'Arcy _東 [Demo]";
  await sql("UPDATE tenants SET name=? WHERE id IN ('recPerson1','recPerson2')", label).run();
  const store = createD1Store(db, today);
  expect(await store.findTenants(label)).toEqual(['recPerson1', 'recPerson2']);
  expect(await store.findTenants("' OR 1=1 --")).toEqual([]);
  expect(await store.getTenantName('recPerson1')).toBe(label);
  const p = store.readPortfolio(today);
  expect((await p.tenancies()).find((x) => x.id === 'recLease4')?.fields['End Date']).toBe('2026-03-31');
  expect(await p.changes()).toEqual([]);
});

sharedContract(() => createD1Store(db, today));

it('D07 orders same-clock decisions and counts receipts once even with multiple linked decisions', async () => {
  const store = () => createD1Store(db, today);
  const apply = (id: string, type: 'One-off' | 'Restore', from: number, to: number) =>
    store().applyRentDecision({
      operationId: id,
      expected: 'shown',
      current: 'shown',
      change: {
        tenancyId: 'recLease1',
        type,
        chargeId: 'recBill1M12',
        effectiveDate: '2026-12-01',
        previousCents: from,
        newCents: to,
        reason: 'Demo',
      },
      updates: [{ id: 'recBill1M12', due: '2026-12-01', previousCents: from, newCents: to }],
      missing: [],
    });
  expect((await apply('opA', 'One-off', 70000, 65000)).status).toBe('committed');
  expect((await apply('opB', 'Restore', 65000, 70000)).status).toBe('committed');
  const history = await store().readPortfolio(today).changes();
  expect(history.map((c) => c.type)).toEqual(['One-off', 'Restore']);
  expect(history[0]!.createdTime < history[1]!.createdTime).toBe(true);
  for (const n of [0, 1]) {
    const result = await store().recordPayment({
      operationId: 'pay' + n,
      expected: 'shown',
      current: 'shown',
      chargeId: 'recBill1M12',
      amountCents: 10000,
      expectedBalanceCents: 70000 - n * 10000,
      label: 'Demo',
      method: 'Cash',
      notes: '',
      paidDate: today,
    });
    expect(result.status).toBe('committed');
  }
  expect((await store().getCharge('recBill1M12'))?.Balance).toBe(500);
  expect((await store().getPaymentTenancy('recLease1'))?.Balance).toBe(1900);
});

it('D08 B07 preserves a paid historic bond sharing a period, and blocks current overlap', async () => {
  const add = (id: string, period: string, due: string) =>
    sql(
      "INSERT INTO charges(id,label,tenancy_id,kind,period,due_date,amount_cents) VALUES(?,'Bond','recLease1','Bond',?,?,50000)",
      id,
      period,
      due,
    ).run();
  await add('recOldBond', '2026-09', '2026-09-01');
  await sql(
    "INSERT INTO payments(id,label,charge_id,amount_cents) VALUES('recReceiptBond','Bond','recOldBond',50000)",
  ).run();
  await sql(
    "INSERT INTO charges(id,label,tenancy_id,kind,period,due_date,amount_cents) VALUES('recLegacy','Rent','recLease1','Rent','2026-08','2026-07-31',70000)",
  ).run();
  const preview = () => previewGeneration(createD1Store(db, today), new Date('2026-12-15T00:00:00Z'));
  expect((await preview()).bills.map((b) => b.tenancyId)).toContain('recLease1');
  await add('recBadBond', '2026-08', '2027-01-01');
  expect((await preview()).pending).toContainEqual({ conflict: 'recLease1' });
  const rows = await createD1Store(db, today).readPortfolio(today).charges();
  expect(rows.find((r) => r.id === 'recOldBond')?.fields).toMatchObject({
    Type: 'Bond',
    Period: '2026-09',
    Status: 'Paid',
    Payments: ['recReceiptBond'],
  });
});

it('distinguishes paid, partial and overdue on a Melbourne calendar boundary, keeping undated debt', async () => {
  await sql(
    "INSERT INTO payments(id,label,charge_id,amount_cents) VALUES('recExtra','Partial','recBill1M12',100)",
  ).run();
  const at = (date: string) => createD1Store(db, date).getCharge('recBill1M12');
  expect((await at('2026-12-01'))?.Status).toBe('Partial');
  expect((await at('2026-12-02'))?.Status).toBe('Overdue');
  await sql("UPDATE charges SET due_date=NULL WHERE id='recBill2M12'").run();
  const open = await createD1Store(db, today).listOutstanding({
    purpose: 'pay',
    today,
    tenancyId: 'recLease2',
  });
  expect(open.find((x) => x.id === 'recBill2M12')?.fields).toMatchObject({
    Balance: 700,
    'Due Date': undefined,
  });
});
