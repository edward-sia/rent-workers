import { vi } from 'vitest';
import { db, sql } from './local';

type Value = string | number | null;
export type Table =
  | 'properties'
  | 'rooms'
  | 'tenants'
  | 'tenancies'
  | 'charges'
  | 'payments'
  | 'rent_changes';
export type Stored = Record<string, Value>;

export async function insert(table: Table, ...records: Record<string, Value>[]) {
  for (const record of records) {
    const columns = Object.keys(record);
    await sql(
      `INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
      ...Object.values(record),
    ).run();
  }
}

export async function stored(table: Table): Promise<Stored[]> {
  return (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all<Stored>()).results;
}

export async function snapshot() {
  const tables: Table[] = [
    'properties',
    'rooms',
    'tenants',
    'tenancies',
    'charges',
    'payments',
    'rent_changes',
  ];
  return Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await stored(table)])));
}

export const PRIVATE_DETAIL = 'private-database-detail';

export async function rejectWrites(table: Table, method: 'INSERT' | 'UPDATE', condition = '1') {
  await sql(
    `CREATE TRIGGER reject_${table}_${method} BEFORE ${method} ON ${table} WHEN ${condition}
     BEGIN SELECT RAISE(ABORT,'constraint failed: ${PRIVATE_DETAIL}'); END`,
  ).run();
}

export async function allowWrites(table: Table, method: 'INSERT' | 'UPDATE') {
  await sql(`DROP TRIGGER reject_${table}_${method}`).run();
}

export function loseBatch(moment: 'before commit' | 'after commit') {
  const batch = db.batch.bind(db);
  return vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
    if (moment === 'after commit') await batch(statements);
    throw Error(PRIVATE_DETAIL);
  });
}

export function failReads(matching = /./) {
  const prepare = db.prepare.bind(db);
  return vi.spyOn(db, 'prepare').mockImplementation((query) => {
    if (matching.test(query)) throw Error(PRIVATE_DETAIL);
    return prepare(query);
  });
}
