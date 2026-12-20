import { TABLES } from '@rent/airtable-client';
import { PROPERTIES, startingRecords } from '../../database/test/records';
import { db, sql } from './local';

// Only the fixed fictional walkthrough. This is deliberately not an importer.
export async function seed() {
  const data = startingRecords();
  await db.batch([
    ...data[PROPERTIES]!.map(({ id, fields: f }) =>
      sql('INSERT INTO properties(id,name,mode) VALUES(?,?,?)', id, String(f.Name), String(f['Rental Mode'])),
    ),
    ...data[TABLES.ROOMS]!.map(({ id, fields: f }) =>
      sql(
        "INSERT INTO rooms(id,code,property_id,default_cents,status) VALUES(?,?,'recHouse',70000,'Occupied')",
        id,
        String(f.Code),
      ),
    ),
    ...data[TABLES.TENANTS]!.map(({ id, fields: f }) =>
      sql('INSERT INTO tenants(id,name) VALUES(?,?)', id, String(f.Name)),
    ),
    ...data[TABLES.TENANCIES]!.map(({ id, fields: f }) =>
      sql(
        'INSERT INTO tenancies(id,label,room_id,tenant_id,start_date,end_date,monthly_cents,due_day) VALUES(?,?,?,?,?,?,70000,1)',
        id,
        String(f.Label),
        (f.Room as string[])[0]!,
        (f.Tenant as string[])[0]!,
        String(f['Start Date']),
        f['End Date'] ? String(f['End Date']) : null,
      ),
    ),
    ...data[TABLES.CHARGES]!.map(({ id, fields: f }) =>
      sql(
        "INSERT INTO charges(id,label,tenancy_id,kind,period,due_date,amount_cents) VALUES(?,?,?,'Rent',?,?,70000)",
        id,
        String(f.Label),
        (f.Tenancy as string[])[0]!,
        String(f.Period),
        String(f['Due Date']),
      ),
    ),
    ...data[TABLES.PAYMENTS]!.map(({ id, fields: f }) =>
      sql(
        'INSERT INTO payments(id,label,charge_id,amount_cents,paid_date) VALUES(?,?,?,70000,?)',
        id,
        String(f.Label),
        (f.Charge as string[])[0]!,
        String(f['Paid Date']),
      ),
    ),
  ]);
}
