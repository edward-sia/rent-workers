import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare } from 'miniflare';
import { startingRecords, tableIds } from '../../packages/database/test/records';
import { calculate, type CheckedRecords } from '../rental-checks';
import { digest, names, normalize, type Records } from '../rental-records';

export const stamp = new Date('2026-12-09T01:00:00.000Z');
export const day = '2026-12-09';

export function rentals(): Records {
  const raw = startingRecords();
  const createdTime = stamp.toISOString();
  const rows = Object.fromEntries(
    names.map((name) => [
      name,
      raw[tableIds[name]]!.map((r) => ({ ...r, createdTime })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    ]),
  ) as Records;
  rows['Rent Changes'].push({
    id: 'recChange',
    createdTime,
    fields: {
      Tenancy: ['recLease1'],
      Type: 'Ongoing',
      'Effective Date': '2027-01-01',
      'Previous Amount': 700,
      'New Amount': 750,
      Reason: 'Future demo',
    },
  });
  return rows;
}

export function swapReceipts(rows: Records) {
  const [a, b] = rows.Payments;
  [a!.fields.Charge, b!.fields.Charge] = [b!.fields.Charge, a!.fields.Charge];
  return rows;
}

export async function checked(rows = rentals(), now = stamp): Promise<CheckedRecords> {
  const entries = normalize(rows, day);
  const capturedAt = now.toISOString();
  return {
    bundle: { checksum: digest({ capturedAt, entries }), capturedAt, day },
    entries,
    expected: await calculate(entries, day, capturedAt),
  };
}

export async function rehearsal<T>(use: (db: D1Database) => Promise<T>): Promise<T> {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response(null)}}',
    d1Databases: ['REHEARSAL'],
    d1Persist: false,
  });
  try {
    return await use((await mf.getD1Database('REHEARSAL')) as unknown as D1Database);
  } finally {
    await mf.dispose();
  }
}
