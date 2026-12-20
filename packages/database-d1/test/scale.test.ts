import { expect, it, vi } from 'vitest';
import { previewGeneration } from '@rent/database';
import { createD1Store } from '../src';
import { paymentQuery, reminderQuery } from '../src/queries';
import { db, migrate, sql, today } from './local';

// Generate ten years of monthly bills entirely in the disposable binding.
it('P02 P04 indexes the outstanding subset and bounds billing and maximum move-in queries', async () => {
  await migrate();
  await sql(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<100)
    INSERT INTO tenancies(id,label,start_date,monthly_cents,due_day)
    SELECT 'recL'||n,'Unit '||n,'2017-01-01',90000,1 FROM seq`).run();
  await sql(`WITH RECURSIVE months(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM months WHERE n<119)
    INSERT INTO charges(id,label,tenancy_id,kind,period,due_date,amount_cents)
    SELECT 'recB'||t.id||'M'||n,'Rent',t.id,'Rent',strftime('%Y-%m','2017-01-01','+'||n||' months'),
    date('2017-01-01','+'||n||' months'),90000 FROM tenancies t CROSS JOIN months`).run();
  await sql(`INSERT INTO payments(id,charge_id,amount_cents,label)
    SELECT 'recP'||id,id,90000,'Paid' FROM charges WHERE period<'2026-11'`).run();

  const plans = await Promise.all([
    sql('EXPLAIN QUERY PLAN ' + reminderQuery).all<{ detail: string }>(),
    sql('EXPLAIN QUERY PLAN ' + paymentQuery, 'recL1').all<{ detail: string }>(),
  ]);
  expect(plans[0].results.some((r) => r.detail.includes('charges_outstanding'))).toBe(true);
  expect(plans[1].results.some((r) => r.detail.includes('charges_tenancy_due_open'))).toBe(true);
  const outstanding = await sql(reminderQuery).all();
  expect(outstanding.results).toHaveLength(200);
  const one = await sql(paymentQuery, 'recL1').all();
  expect(one.results).toHaveLength(2);
  const size = one.meta.size_after;
  expect(one.meta.rows_read).toBeLessThan(10);
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThan(500_000_000);

  const prepare = vi.spyOn(db, 'prepare');
  try {
    const store = createD1Store(db, today);
    const plan = await previewGeneration(store, new Date('2026-12-15T00:00:00Z'));
    expect(plan.bills).toHaveLength(100);
    const batch = vi.spyOn(db, 'batch');
    const result = await store.generateRents(plan.bills);
    const writes = (await batch.mock.results[0]!.value).map((x: D1Result) => x.meta.rows_written);
    batch.mockRestore();
    expect(result.filter((x) => x.status === 'committed')).toHaveLength(100);
    const billingStatements = prepare.mock.calls.length;
    expect(billingStatements).toBeLessThanOrEqual(50);

    await sql("INSERT INTO rooms(id,code,status) VALUES('recR','NEW','Vacant')").run();
    prepare.mockClear();
    const bot = createD1Store(db, today);
    await bot.readRooms();
    await bot.findTenants('Demo');
    const move = await bot.moveIn({
      operationId: 'maximum',
      expected: 'review',
      current: 'review',
      name: 'Demo',
      roomId: 'recR',
      label: 'Demo lease',
      monthlyRent: 900,
      start: '2026-10-20',
      dueDay: 20,
      bills: ['2026-10', '2026-11', '2026-12', '2027-01'].map((period) => ({
        period,
        dueDate: period + '-20',
        amount: 900,
      })),
      roomStatus: 'Occupied',
      bond: 900,
    });
    expect(move.ids).toHaveLength(8);
    const moveStatements = prepare.mock.calls.length;
    expect(moveStatements).toBeLessThanOrEqual(50);
    const bond = await sql("SELECT period FROM charges WHERE kind='Bond'").first();
    expect(bond).toEqual({ period: null });
    console.info(
      '[metrics]',
      JSON.stringify({
        size,
        billingStatements,
        moveStatements,
        generationRowsWritten: writes.reduce((a: number, b: number) => a + b, 0),
        reminderRowsRead: outstanding.meta.rows_read,
        paymentRowsRead: one.meta.rows_read,
        plans: plans.map((p) => p.results.map((r) => r.detail)),
      }),
    );
  } finally {
    prepare.mockRestore();
  }
}, 30000);
