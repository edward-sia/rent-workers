import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare } from 'miniflare';
import { startingRecords, order } from '../../packages/database/test/records';
import { entities, type Name, type SourceRecord } from '../rental-snapshot';
export const stamp = new Date('2026-12-09T01:00:00.000Z');

export function source(issue = '') {
  const raw = startingRecords();
  const tables = [
    'Properties',
    'Rooms',
    'Tenants',
    'Tenancies',
    'Charges',
    'Payments',
    'Rent Changes',
  ] as const;
  const rows = {} as Record<Name, SourceRecord[]>;
  tables.forEach((name, i) => {
    rows[name] = raw[order[i]!]!.map((r) => ({ ...r, createdTime: stamp.toISOString() }));
  });
  rows['Rent Changes'].push({
    id: 'recChange',
    createdTime: stamp.toISOString(),
    fields: {
      Tenancy: ['recLease1'],
      Type: 'Ongoing',
      'Effective Date': '2027-01-01',
      'Previous Amount': 700,
      'New Amount': 750,
      Reason: 'Future demo',
    },
  });
  if (issue === 'swapped') {
    const a = rows.Payments[0]!.fields,
      b = rows.Payments[1]!.fields;
    [a.Charge, b.Charge] = [b.Charge, a.Charge];
  }
  for (const r of rows.Charges) {
    const paid = rows.Payments.filter((p) => (p.fields.Charge as string[]).includes(r.id));
    Object.assign(r.fields, {
      'Amount Paid': paid.length ? 700 : 0,
      Balance: paid.length ? 0 : 700,
      Status: paid.length ? 'Paid' : 'Overdue',
      Health: paid.length ? '🟢' : '🔴',
      Payments: paid.map((x) => x.id),
    });
  }
  for (const r of rows.Tenancies) {
    const former = r.id === 'recLease4';
    Object.assign(r.fields, {
      'Total Billed': former ? 2100 : 2800,
      'Total Paid': 700,
      Balance: former ? 1400 : 2100,
      Status: former ? 'Ended' : 'In Arrears',
      Health: '🔴',
    });
  }
  if (issue === 'states') {
    rows.Payments.push({
      id: 'recPartial',
      createdTime: stamp.toISOString(),
      fields: {
        Label: 'Partial',
        Charge: ['recBill1M12'],
        Amount: 15,
        'Paid Date': '2026-12-09',
      },
    });
    Object.assign(rows.Charges.find((x) => x.id === 'recBill1M12')!.fields, {
      'Due Date': '2026-12-09',
      'Amount Paid': 15,
      Balance: 685,
      Status: 'Partial',
      Health: '🟡',
      Payments: ['recPartial'],
    });
    Object.assign(rows.Charges.find((x) => x.id === 'recBill2M12')!.fields, {
      'Due Date': '2026-12-10',
      Status: 'Due',
      Health: '🟡',
    });
    rows.Charges.push({
      id: 'recHistoricalBond',
      createdTime: stamp.toISOString(),
      fields: {
        Type: 'Bond',
        Period: '2026-09',
        Tenancy: ['recLease1'],
        Label: 'Bond',
        'Due Date': '2026-09-01',
        Amount: 100,
        Balance: 100,
        Status: 'Overdue',
        Health: '🔴',
      },
    });
    Object.assign(rows.Tenancies[0]!.fields, { 'Total Billed': 2900, 'Total Paid': 715, Balance: 2185 });
  }
  for (const r of rows.Charges) {
    const days = (Date.parse('2026-12-09') - Date.parse(String(r.fields['Due Date']))) / 86400000;
    r.fields['Days Overdue'] = r.fields.Status === 'Overdue' ? days : 0;
  }
  for (const [parent, child, key] of [
    ['Properties', 'Rooms', 'Property'],
    ['Rooms', 'Tenancies', 'Room'],
    ['Tenants', 'Tenancies', 'Tenant'],
    ['Tenancies', 'Charges', 'Tenancy'],
    ['Tenancies', 'Rent Changes', 'Tenancy'],
    ['Charges', 'Rent Changes', 'Charge'],
  ] as const) {
    for (const r of rows[parent]) {
      const links = rows[child].filter((other) =>
        (other.fields[key] as string[] | undefined)?.includes(r.id),
      );
      r.fields[child] = links.map((other) => other.id);
      if (parent === 'Tenancies' && child === 'Charges')
        r.fields['Days Overdue'] = Math.max(...links.map((other) => Number(other.fields['Days Overdue'])));
    }
  }
  if (issue === 'link') rows.Payments[0]!.fields.Charge = ['recBad'];
  if (issue === 'money') rows.Payments[0]!.fields.Amount = 2.001;
  if (issue === 'formula') rows.Charges[0]!.fields.Health = '🔴';
  if (issue === 'extra') rows.Rooms[0]!.fields.Secret = 'private note';
  if (issue === 'attachment') rows.Payments[0]!.fields.Receipt = [{ id: 'attFake' }];
  if (issue === 'duplicate') rows.Tenants.push(rows.Tenants[0]!);
  let calls = 0,
    pass = 0;
  const schema = tables.map((name, i) => ({
    name,
    id: order[i],
    fields: [
      ...Object.keys(entities[name].fields),
      ...entities[name].derived,
      ...entities[name].airtableOnly,
    ].map((key) => {
      const kind = entities[name].fields[key]?.[1];
      const link = tables.includes((kind ?? key) as Name);
      const type = link
        ? 'multipleRecordLinks'
        : kind === 'cents'
          ? 'currency'
          : kind === 'day'
            ? 'number'
            : kind === 'date'
              ? 'date'
              : entities[name].derived.includes(key)
                ? 'formula'
                : 'singleLineText';
      return {
        name: key,
        type,
        ...(link ? { options: { linkedTableId: order[tables.indexOf((kind ?? key) as Name)] } } : {}),
      };
    }),
  }));
  return {
    pages: () => calls,
    rows,
    read: async (path: string) => {
      calls++;
      if (path.startsWith('/meta/')) {
        pass++;
        return { tables: issue === 'schema' ? schema.slice(1) : schema };
      }
      const url = new URL('https://example.invalid' + path);
      const name = tables[order.indexOf(url.pathname.split('/').at(-1)!)]!;
      const records = structuredClone(rows[name]);
      if (pass === 2 && name === 'Tenants' && issue === 'drift') records[0]!.fields.Name = 'Changed';
      if (name === 'Charges') {
        if (issue === 'cycle') return { records: [], offset: 'loop' };
        if (url.searchParams.has('offset')) return { records: records.slice(5) };
        if (issue === 'truncated' && pass === 1) return { records: records.slice(0, 5) };
        return { records: records.slice(0, 5), offset: 'second' };
      }
      return { records };
    },
  };
}

export async function rehearsal(check: (db: D1Database) => Promise<void>) {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response(null)}}',
    d1Databases: ['REHEARSAL'],
    d1Persist: false,
  });
  try {
    await check((await mf.getD1Database('REHEARSAL')) as unknown as D1Database);
  } finally {
    await mf.dispose();
  }
}
