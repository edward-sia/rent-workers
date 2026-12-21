import { createHash } from 'node:crypto';
import { z } from 'zod';
import { calendarTime, validateBillPeriod, isHistoricalBond } from '@rent/tenancy';

export const stagingBase = 'appzRYFa1yW5pQDEW';
export const names = [
  'Properties',
  'Tenants',
  'Rooms',
  'Tenancies',
  'Charges',
  'Payments',
  'Rent Changes',
] as const;
export type Name = (typeof names)[number];
type Kind = 'text' | 'singleLineText' | 'date' | 'cents' | 'day' | 'period' | Name;
type Entity = {
  table: string;
  fields: Record<string, [string, Kind]>;
  derived: string[];
  airtableOnly: string[];
  required: string[];
};
export const entities: Record<Name, Entity> = {
  Properties: {
    table: 'properties',
    fields: {
      Name: ['name', 'text'],
      'Rental Mode': ['mode', 'text'],
      Gas: ['gas', 'singleLineText'],
      Electricity: ['electricity', 'singleLineText'],
      Internet: ['internet', 'singleLineText'],
      Water: ['water', 'singleLineText'],
    },
    required: ['Name', 'Rental Mode'],
    derived: ['Rooms'],
    airtableOnly: ['Council', 'Max Residents', 'Status'],
  },
  Tenants: {
    table: 'tenants',
    fields: { Name: ['name', 'text'], Notes: ['notes', 'text'] },
    required: ['Name'],
    derived: ['Tenancies'],
    airtableOnly: ['Phone', 'Emergency Contact', 'Languages', 'ID_Documents'],
  },
  Rooms: {
    table: 'rooms',
    fields: {
      Code: ['code', 'text'],
      Property: ['property_id', 'Properties'],
      'Default Rent': ['default_cents', 'cents'],
      Status: ['status', 'text'],
    },
    required: ['Code', 'Property'],
    derived: ['Tenancies'],
    airtableOnly: ['Notes'],
  },
  Tenancies: {
    table: 'tenancies',
    fields: {
      Label: ['label', 'text'],
      Room: ['room_id', 'Rooms'],
      Tenant: ['tenant_id', 'Tenants'],
      'Start Date': ['start_date', 'date'],
      'End Date': ['end_date', 'date'],
      'Monthly Rent': ['monthly_cents', 'cents'],
      'Due Day': ['due_day', 'day'],
      Frequency: ['frequency', 'text'],
    },
    required: ['Label', 'Room', 'Tenant', 'Start Date', 'Monthly Rent'],
    derived: [
      'Charges',
      'Rent Changes',
      'Total Billed',
      'Total Paid',
      'Balance',
      'Days Overdue',
      'Status',
      'Health',
    ],
    airtableOnly: ['Bond', 'Notes'],
  },
  Charges: {
    table: 'charges',
    fields: {
      Label: ['label', 'text'],
      Tenancy: ['tenancy_id', 'Tenancies'],
      Type: ['kind', 'text'],
      Period: ['period', 'period'],
      'Due Date': ['due_date', 'date'],
      Amount: ['amount_cents', 'cents'],
    },
    required: ['Label', 'Tenancy', 'Type', 'Amount', 'Due Date'],
    derived: ['Payments', 'Rent Changes', 'Amount Paid', 'Balance', 'Days Overdue', 'Status', 'Health'],
    airtableOnly: ['Notes'],
  },
  Payments: {
    table: 'payments',
    fields: {
      Label: ['label', 'text'],
      Charge: ['charge_id', 'Charges'],
      Amount: ['amount_cents', 'cents'],
      'Paid Date': ['paid_date', 'date'],
      Method: ['method', 'text'],
      Notes: ['notes', 'text'],
    },
    required: ['Label', 'Charge', 'Amount'],
    derived: [],
    airtableOnly: ['Receipt', 'Incoming_Transactions'],
  },
  'Rent Changes': {
    table: 'rent_changes',
    fields: {
      Tenancy: ['tenancy_id', 'Tenancies'],
      Charge: ['charge_id', 'Charges'],
      Type: ['kind', 'text'],
      'Effective Date': ['effective_date', 'date'],
      'Previous Amount': ['previous_cents', 'cents'],
      'New Amount': ['new_cents', 'cents'],
      Reason: ['reason', 'text'],
    },
    required: ['Tenancy', 'Type', 'Effective Date', 'Previous Amount', 'New Amount'],
    derived: [],
    airtableOnly: [],
  },
};

export type Value = string | number | null;
export type DataRow = Record<string, Value> & { id: string; created_at: string };
export type Entry = { name: Name; row: DataRow };
export const recordSchema = z
  .object({
    id: z.string().regex(/^rec[A-Za-z0-9_-]+$/),
    createdTime: z.string().datetime(),
    fields: z.record(z.unknown()),
  })
  .strict();
export type SourceRecord = z.infer<typeof recordSchema>;
export const metadata = z
  .object({
    id: z.string().regex(/^tbl[a-zA-Z0-9]+$/),
    name: z.string(),
    fields: z.array(z.object({ name: z.string(), type: z.string() }).passthrough()),
  })
  .passthrough();
export type Schema = z.infer<typeof metadata>[];
export type Records = Record<Name, SourceRecord[]>;
export function digest(data: unknown): string {
  const text = JSON.stringify(data, (_key, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
  return createHash('sha256').update(text).digest('hex');
}

export function check(condition: unknown, category: string): asserts condition {
  if (!condition) throw Error(category);
}

export function cents(amount: unknown) {
  check(typeof amount === 'number' && Number.isFinite(amount), 'money');
  const n = Number(amount.toFixed(2).replace('.', ''));
  check(Number.isSafeInteger(n) && n / 100 === amount, 'money');
  return n;
}

function field(value: unknown, kind: Kind, ids: Record<Name, Set<string>>): Value {
  if (value === undefined) return null;
  if (kind === 'cents') {
    const n = cents(value);
    check(n > 0, 'money');
    return n;
  }
  if (kind === 'day') {
    check(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 28, 'day');
    return value;
  }
  if (kind === 'text' || kind === 'singleLineText' || kind === 'date' || kind === 'period') {
    check(typeof value === 'string', 'type');
    if (kind === 'date' || kind === 'period') calendarTime(kind === 'date' ? value : value + '-01');
    return value;
  }
  check(Array.isArray(value) && value.length === 1 && ids[kind].has(value[0]), 'link');
  return value[0];
}

export function normalize(records: Records, asOf: string): Entry[] {
  const ids = {} as Record<Name, Set<string>>;
  const all = new Set<string>();
  for (const name of names) {
    ids[name] = new Set();
    for (const r of records[name]) {
      check(!all.has(r.id), 'duplicate');
      ids[name].add(r.id);
      all.add(r.id);
    }
  }
  const entries: Entry[] = [];
  const codes = new Set<string>(),
    periods = new Set<string>();
  const bills = new Map<string, DataRow>();
  for (const name of names) {
    const entity = entities[name];
    for (const r of records[name]) {
      const row: DataRow = { id: r.id, created_at: r.createdTime };
      for (const key of Object.keys(r.fields)) {
        // Older snapshots can still contain these values. Never map them to D1.
        if (entity.airtableOnly.includes(key)) continue;
        check(Object.hasOwn(entity.fields, key) || entity.derived.includes(key), 'unexpected field');
      }
      for (const [key, [column, kind]] of Object.entries(entity.fields)) {
        row[column] = field(r.fields[key], kind, ids);
        if (entity.required.includes(key))
          check(row[column] !== null && String(row[column]).trim(), 'missing field');
      }
      if (name === 'Properties')
        check(['By unit', 'Entire property', 'By room'].includes(String(row.mode)), 'mode');
      if (name === 'Rooms') {
        const code = String(row.code).toLowerCase();
        check(!codes.has(code) && !/\s/.test(code), 'room code');
        codes.add(code);
        check(
          row.status === null ||
            ['Occupied', 'Vacant', 'Maintenance', 'Archived'].includes(String(row.status)),
          'room status',
        );
      }
      if (name === 'Tenancies') {
        check(!row.end_date || String(row.end_date) >= String(row.start_date), 'dates');
        check(row.frequency === null || row.frequency === 'Monthly', 'frequency');
      }
      if (name === 'Charges') {
        bills.set(r.id, row);
        if (row.kind === 'Rent') {
          check(typeof row.period === 'string', 'missing period');
          validateBillPeriod(row.period, String(row.due_date), asOf.slice(0, 7));
          const key = row.tenancy_id + '|' + row.period;
          check(!periods.has(key), 'duplicate rent');
          periods.add(key);
        } else
          check(
            row.kind === 'Bond' &&
              (!row.period ||
                isHistoricalBond('Bond', String(row.period), String(row.due_date), asOf.slice(0, 7))),
            'bill type',
          );
      }
      if (name === 'Rent Changes') {
        const single = row.kind === 'One-off' || row.kind === 'Restore';
        check(single || row.kind === 'Ongoing' || row.kind === 'Cancel', 'decision type');
        check(single === !!row.charge_id, 'decision link');
        if (single) {
          const bill = bills.get(String(row.charge_id));
          check(
            bill &&
              bill.tenancy_id === row.tenancy_id &&
              bill.kind === 'Rent' &&
              bill.due_date === row.effective_date &&
              String(row.reason ?? '').trim(),
            'decision owner',
          );
        }
      }
      entries.push({ name, row });
    }
  }
  return entries;
}
