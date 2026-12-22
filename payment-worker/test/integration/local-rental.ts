import { expect, vi } from 'vitest';
import { createD1Store } from '@rent/database-d1';
import { db, migrate, sql, today } from '../../../packages/database-d1/test/local';
import { entities as mapping, names, cents } from '../../../scripts/rental-snapshot';
import { order, startingRecords, CHANGES, tableIds } from '../../../packages/database/test/records';
import { CHARGES, PAYMENTS } from './helpers';

const entities = ['properties', 'rooms', 'tenants', 'tenancies', 'charges', 'payments', 'rent_changes'];
type Tables = ReturnType<typeof startingRecords>;
async function seed(tables: Tables) {
  for (const name of names) {
    const { fields, table } = mapping[name];
    const columns = ['id', 'created_at', ...Object.values(fields).map(([column]) => column)];
    const values = Object.keys(fields);
    const rows = tables[tableIds[name]]!.map(({ id, fields: row, createdTime }) => [
      id,
      createdTime ?? '2026-12-01T00:00:00.000Z',
      ...values.map((key) => {
        const value = row[key];
        if (value === undefined) return null;
        if (Array.isArray(value)) return value[0]!;
        return fields[key]![1] === 'cents' ? cents(value) : value;
      }),
    ]);
    const select = columns.map((_, i) => `json_extract(value,'$[${i}]')`).join(',');
    for (let i = 0; i < rows.length; i += 200)
      await sql(
        `INSERT INTO ${table}(${columns.join(',')}) SELECT ${select} FROM json_each(?)`,
        JSON.stringify(rows.slice(i, i + 200)),
      ).run();
  }
}

export async function localRental(tables = startingRecords()) {
  await migrate();
  await seed(tables);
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
  let observed = 0;
  async function sync(tables: ReturnType<typeof startingRecords>, writes: string[], initial = false) {
    const events = (
      await sql('SELECT event FROM observed WHERE rowid>? ORDER BY rowid', observed).all<{
        event: string;
      }>()
    ).results;
    if (!events.length && !initial) return;
    observed += events.length;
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
    for (const [i, table] of [
      [2, 'tenants'],
      [5, 'payments'],
    ] as const) {
      const notes = await sql('SELECT id,notes FROM ' + table + ' WHERE notes IS NOT NULL').all<{
        id: string;
        notes: string;
      }>();
      for (const note of notes.results)
        tables[order[i]!]!.find((r) => r.id === note.id)!.fields.Notes = note.notes;
    }
    const paidByBill = new Map<string, number>();
    for (const { fields } of tables[PAYMENTS]!) {
      const id = (fields.Charge as string[])[0]!;
      paidByBill.set(id, (paidByBill.get(id) ?? 0) + cents(fields.Amount));
    }
    for (const r of tables[CHARGES]!) {
      const paid = paidByBill.get(r.id) ?? 0;
      expect(r.fields.Balance).toBe((cents(r.fields.Amount) - paid) / 100);
      r.fields['Amount Paid'] = paid / 100;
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
  // Read original rows using the same projection as subsequent snapshots.
  await sync(tables, [], true);
  async function externalReceipt(id: string, bill: string, amount: number) {
    await sql(
      "INSERT INTO payments(id,label,charge_id,amount_cents) VALUES(?,'External',?,?)",
      id,
      bill,
      cents(amount),
    ).run();
    await sync(tables, []);
  }
  function loseResponseAfterCommit() {
    const batch = db.batch.bind(db);
    const spy = vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      spy.mockRestore();
      await batch(statements);
      throw Error('Simulated lost acknowledgement');
    });
  }
  return { create, sync, tables, externalReceipt, loseResponseAfterCommit };
}
