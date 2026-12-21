import { expect } from 'vitest';
import { createD1Store } from '@rent/database-d1';
import { db, migrate, sql, today } from '../../../packages/database-d1/test/local';
import { seed } from '../../../packages/database-d1/test/seed';
import { order, startingRecords, CHANGES } from '../../../packages/database/test/records';
import { CHARGES, PAYMENTS } from './helpers';

const entities = ['properties', 'rooms', 'tenants', 'tenancies', 'charges', 'payments', 'rent_changes'];
export async function localRental() {
  await migrate();
  await seed();
  // Observe physical mutations independently of the store's return value. A receipt's
  // derived paid_cents and billing_revision changes are not additional user edits.
  await db.batch([
    sql('CREATE TABLE observed (event TEXT)'),
    ...entities.flatMap((name, i) =>
      ['INSERT', 'UPDATE'].map((method) => {
        const action =
          method === 'INSERT'
            ? method
            : name === 'charges'
              ? 'UPDATE OF amount_cents,label,kind,period,due_date,tenancy_id'
              : name === 'tenancies'
                ? 'UPDATE OF label,room_id,tenant_id,start_date,end_date,due_day,monthly_cents,frequency'
                : method;
        const event = (method === 'INSERT' ? 'POST ' : 'PATCH ') + order[i];
        return sql(`CREATE TRIGGER observe_${name}_${method} AFTER ${action} ON ${name}
        BEGIN INSERT INTO observed VALUES('${event}'); END`);
      }),
    ),
  ]);
  const create = () => createD1Store(db, today);
  async function sync(tables: ReturnType<typeof startingRecords>, writes: string[], initial = false) {
    const events = (
      await sql('SELECT event FROM observed WHERE rowid>? ORDER BY rowid', writes.length).all<{
        event: string;
      }>()
    ).results;
    if (!events.length && !initial) return;
    writes.push(...events.map((x) => x.event));
    const p = create().readPortfolio(today);
    const changes = (await p.changes()).map((c) => ({
      id: c.id,
      createdTime: c.createdTime,
      fields: {
        Tenancy: [c.tenancyId],
        Type: c.type,
        'Effective Date': c.effectiveDate,
        'Previous Amount': c.previousCents / 100,
        'New Amount': c.newCents / 100,
        ...(c.reason ? { Reason: c.reason } : {}),
        ...(c.chargeId ? { Charge: [c.chargeId] } : {}),
      },
    }));
    const data = await Promise.all([
      p.properties(),
      p.rooms(),
      p.renters(),
      p.tenancies(),
      p.charges(),
      p.payments(),
    ]);
    data.forEach((rows, i) => {
      tables[order[i]!] = rows as (typeof tables)[string];
    });
    tables[CHANGES] = changes;
    for (const r of tables[CHARGES]!) {
      const receipts = tables[PAYMENTS]!.filter((x) => (x.fields.Charge as string[])[0] === r.id);
      const total = receipts.reduce((sum, x) => sum + Number(x.fields.Amount), 0);
      expect(r.fields.Balance).toBe(Number(r.fields.Amount) - total);
      r.fields['Amount Paid'] = total;
      r.fields['Rent Changes'] = changes.filter((x) => x.fields.Charge?.[0] === r.id).map((x) => x.id);
    }
    for (const r of tables[order[3]!]!) {
      r.fields.Charges = tables[CHARGES]!.filter((x) => (x.fields.Tenancy as string[])[0] === r.id).map(
        (x) => x.id,
      );
      r.fields['Rent Changes'] = changes.filter((x) => x.fields.Tenancy[0] === r.id).map((x) => x.id);
    }
    for (const r of tables[order[0]!]!) {
      r.fields.Rooms = tables[order[1]!]!.filter((x) => (x.fields.Property as string[])[0] === r.id).map(
        (x) => x.id,
      );
    }
  }
  const tables = startingRecords();
  // Read original rows using the same projection as subsequent snapshots.
  await sync(tables, [], true);
  return { create, sync, tables };
}
