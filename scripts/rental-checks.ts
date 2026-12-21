import { addDaysISO, calendarTime, resolveSchedule, type RentChange } from '@rent/tenancy';
import { previewGeneration, type BillingSnapshot } from '@rent/database';
import {
  cents,
  check,
  digest,
  entities,
  names,
  type Entry,
  type Name,
  type DataRow,
} from './rental-snapshot';
import { validateSnapshot, type Snapshot } from './export-rental-data';

function group(rows: DataRow[], key: string) {
  const result = new Map<string, DataRow[]>();
  for (const row of rows) {
    const id = String(row[key]);
    const list = result.get(id) ?? [];
    list.push(row);
    result.set(id, list);
  }
  return (id: string) => result.get(id) ?? [];
}

const sum = (rows: DataRow[], key: string) =>
  rows.reduce((total, r) => {
    const next = total + Number(r[key]);
    check(Number.isSafeInteger(next), 'money');
    return next;
  }, 0);

function schedule(entries: Entry[], day: string): BillingSnapshot {
  const tenancies: BillingSnapshot['tenancies'] = [];
  const existing: BillingSnapshot['existing'] = [];
  const changes: RentChange[] = [];
  for (const { name, row: r } of entries) {
    if (name === 'Tenancies' && (!r.end_date || r.end_date > day)) {
      tenancies.push({
        id: r.id,
        fields: {
          Label: String(r.label),
          'Monthly Rent': Number(r.monthly_cents) / 100,
          'Due Day': r.due_day === null ? undefined : Number(r.due_day),
          'Start Date': String(r.start_date),
          'End Date': r.end_date ? String(r.end_date) : undefined,
          Frequency: r.frequency ? String(r.frequency) : undefined,
        },
      });
    }
    if (name === 'Charges')
      existing.push({
        id: r.id,
        fields: {
          Label: String(r.label),
          Tenancy: [String(r.tenancy_id)],
          Type: String(r.kind),
          Period: r.period ? String(r.period) : undefined,
          'Due Date': String(r.due_date),
        },
      });
    if (name === 'Rent Changes')
      changes.push({
        id: r.id,
        createdTime: r.created_at,
        effectiveDate: String(r.effective_date),
        tenancyId: String(r.tenancy_id),
        type: r.kind as RentChange['type'],
        previousCents: Number(r.previous_cents),
        newCents: Number(r.new_cents),
        chargeId: r.charge_id ? String(r.charge_id) : undefined,
        reason: r.reason ? String(r.reason) : undefined,
      });
  }
  return { tenancies, existing, changes };
}

// Source rollups are independent evidence. Never import them as writable balances.
export async function calculate(entries: Entry[], day: string, capturedAt: string) {
  const rows = (n: Name) => entries.filter((x) => x.name === n).map((x) => x.row);
  const charges = rows('Charges'),
    payments = rows('Payments'),
    leases = rows('Tenancies');
  const byCharge = group(payments, 'charge_id'),
    byLease = group(charges, 'tenancy_id');
  const derived = new Map<string, Record<string, unknown>>();
  for (const { name, row } of entries) {
    const fields: Record<string, unknown> = {};
    for (const key of entities[name].derived) if (names.includes(key as Name)) fields[key] = [];
    derived.set(row.id, fields);
  }
  for (const { name, row } of entries) {
    for (const [column, kind] of Object.values(entities[name].fields)) {
      if (!names.includes(kind as Name) || !row[column]) continue;
      const links = derived.get(String(row[column]))?.[name];
      check(Array.isArray(links), 'link');
      links.push(row.id);
    }
  }
  const reminders: { id: string; lease: string; due: string; cents: number; section: string }[] = [];
  const totals = new Map<string, number>();
  for (const bill of charges) {
    const receipts = byCharge(bill.id);
    const paid = sum(receipts, 'amount_cents');
    const balance = Number(bill.amount_cents) - paid;
    const due = String(bill.due_date);
    const status = balance <= 0 ? 'Paid' : due < day ? 'Overdue' : paid > 0 ? 'Partial' : 'Due';
    const overdue = status === 'Overdue' ? (calendarTime(day) - calendarTime(due)) / 86400000 : 0;
    Object.assign(derived.get(bill.id)!, {
      'Amount Paid': paid,
      Balance: balance,
      Status: status,
      'Days Overdue': overdue,
      Health: status === 'Paid' ? '🟢' : status === 'Overdue' ? '🔴' : '🟡',
    });
    if (balance > 0 && due <= addDaysISO(day, 14)) {
      const lease = String(bill.tenancy_id),
        section = due < day ? 'now' : 'soon';
      reminders.push({ id: bill.id, lease, due, cents: balance, section });
      const key = section + '-' + lease;
      totals.set(key, (totals.get(key) ?? 0) + balance);
    }
  }
  for (const lease of leases) {
    const bills = byLease(lease.id);
    const billed = sum(bills, 'amount_cents');
    const paid = bills.reduce((total, b) => total + Number(derived.get(b.id)!['Amount Paid']), 0);
    check(Number.isSafeInteger(paid), 'money');
    const balance = billed - paid;
    const overdue = bills.reduce((max, b) => Math.max(max, Number(derived.get(b.id)!['Days Overdue'])), 0);
    Object.assign(derived.get(lease.id)!, {
      'Total Billed': billed,
      'Total Paid': paid,
      Balance: balance,
      'Days Overdue': overdue,
      Status: lease.end_date && lease.end_date < day ? 'Ended' : balance > 0 ? 'In Arrears' : 'Current',
      Health: balance <= 0 ? '🟢' : balance < Number(lease.monthly_cents) ? '🟡' : '🔴',
    });
  }
  const snapshot = schedule(entries, day);
  // Validate even former tenancies that the monthly job omits.
  for (const lease of leases) {
    const history = snapshot.changes!.filter((c) => c.tenancyId === lease.id);
    resolveSchedule(history);
    for (const c of history) check(c.effectiveDate >= String(lease.start_date), 'decision date');
  }
  const byRoom = group(leases, 'room_id');
  const occupancy = rows('Rooms').map((r) => {
    const occupied = byRoom(r.id).filter(
      (l) => String(l.start_date) <= day && (!l.end_date || l.end_date > day),
    );
    check(occupied.length <= 1, 'overlapping occupancy');
    return {
      id: r.id,
      status: ['Maintenance', 'Archived'].includes(String(r.status))
        ? r.status
        : occupied.length
          ? 'Occupied'
          : 'Vacant',
    };
  });
  const byBill = new Map(charges.map((b) => [b.id, b]));
  function grouped(section: string) {
    return leases
      .flatMap((lease) => {
        const bills = reminders
          .filter((x) => x.lease === lease.id && x.section === section)
          .sort(
            (a, b) =>
              a.due.localeCompare(b.due) ||
              String(byBill.get(a.id)!.kind).localeCompare(String(byBill.get(b.id)!.kind)),
          );
        return bills.length
          ? [
              {
                id: lease.id,
                label: String(lease.label),
                subtotal: totals.get(section + '-' + lease.id),
                first: bills[0]!.due,
                ids: bills.map((b) => b.id),
              },
            ]
          : [];
      })
      .sort(
        (a, b) =>
          a.first.localeCompare(b.first) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
      );
  }
  const preview = await previewGeneration({ readGeneration: async () => snapshot }, new Date(capturedAt));
  return {
    derived,
    occupancy,
    groups: { now: grouped('now'), soon: grouped('soon') },
    reminders: reminders.sort(
      (a, b) => a.due.localeCompare(b.due) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    ),
    summary: {
      billed: sum(charges, 'amount_cents'),
      paid: sum(payments, 'amount_cents'),
      byTenancy: [...totals].sort(),
    },
    preview,
  };
}

export async function preflight(bundle: Snapshot, now: Date) {
  const entries = validateSnapshot(bundle, now);
  const expected = await calculate(entries, bundle.day, bundle.capturedAt);
  check(!expected.preview.pending.some((x) => 'conflict' in x), 'billing conflict');
  for (const name of names) {
    for (const { id, fields } of bundle.records[name]) {
      const derived = expected.derived.get(id)!;
      for (const [key, want] of Object.entries(derived)) {
        const raw = fields[key];
        if (raw === undefined) {
          // Airtable omits empty arrays and blank rollups. Require nonblank results.
          if (Array.isArray(want) && want.length === 0) continue;
          if (want === 0 && ['Total Billed', 'Total Paid', 'Amount Paid', 'Days Overdue'].includes(key))
            continue;
          throw Error('formula');
        }
        const got = Array.isArray(raw)
          ? [...raw].sort()
          : ['Total Billed', 'Total Paid', 'Amount Paid', 'Balance'].includes(key)
            ? cents(raw)
            : raw;
        check(digest(got) === digest(Array.isArray(want) ? [...want].sort() : want), 'formula');
      }
    }
  }
  return { entries, expected };
}
