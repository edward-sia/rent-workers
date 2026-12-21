import { walkthrough } from '../../database/test/walkthrough';
import { db, sql } from './local';

export async function seed() {
  const data = walkthrough();
  await db.batch([
    ...data.properties.map(({ id, fields: f }) =>
      sql('INSERT INTO properties(id,name,mode) VALUES(?,?,?)', id, f.Name, f['Rental Mode']),
    ),
    ...data.rooms.map(({ id, fields: f }) =>
      sql(
        'INSERT INTO rooms(id,code,property_id,default_cents,status) VALUES(?,?,?,?,?)',
        id,
        f.Code,
        f.Property[0]!,
        f['Default Rent'] * 100,
        f.Status,
      ),
    ),
    ...data.tenants.map(({ id, fields: f }) => sql('INSERT INTO tenants(id,name) VALUES(?,?)', id, f.Name)),
    ...data.tenancies.map(({ id, fields: f }) =>
      sql(
        'INSERT INTO tenancies(id,label,room_id,tenant_id,start_date,end_date,monthly_cents,due_day) VALUES(?,?,?,?,?,?,?,?)',
        id,
        f.Label,
        f.Room[0]!,
        f.Tenant[0]!,
        f['Start Date'],
        f['End Date'] ?? null,
        f['Monthly Rent'] * 100,
        f['Due Day'],
      ),
    ),
    ...data.charges.map(({ id, fields: f }) =>
      sql(
        'INSERT INTO charges(id,label,tenancy_id,kind,period,due_date,amount_cents) VALUES(?,?,?,?,?,?,?)',
        id,
        f.Label,
        f.Tenancy[0]!,
        f.Type,
        f.Period,
        f['Due Date'],
        f.Amount * 100,
      ),
    ),
    ...data.payments.map(({ id, fields: f }) =>
      sql(
        'INSERT INTO payments(id,label,charge_id,amount_cents,paid_date) VALUES(?,?,?,?,?)',
        id,
        f.Label,
        f.Charge[0]!,
        f.Amount * 100,
        f['Paid Date'],
      ),
    ),
  ]);
}
