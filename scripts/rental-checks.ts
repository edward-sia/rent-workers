import { addDaysISO, resolveSchedule, type RentChange } from '@rent/tenancy';
import { previewGeneration, type BillingSnapshot } from '@rent/database';
import { check, type DataRow, type Entry, type Name } from './rental-records';

function group<T>(rows: T[], key: keyof T) {
  const result = new Map<string, T[]>();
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

function schedule(entries: Entry[], day: string) {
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

export async function calculate(entries: Entry[], day: string, capturedAt: string) {
  const rows = (n: Name) => entries.filter((x) => x.name === n).map((x) => x.row);
  const charges = rows('Charges'),
    payments = rows('Payments'),
    leases = rows('Tenancies');
  const byCharge = group(payments, 'charge_id'),
    byLease = group(charges, 'tenancy_id');
  const paidByBill = new Map<string, number>();
  const reminders: { id: string; lease: string; due: string; cents: number; section: string }[] = [];
  const horizon = addDaysISO(day, 14);
  const totals = new Map<string, number>();
  for (const bill of charges) {
    const receipts = byCharge(bill.id);
    const paid = sum(receipts, 'amount_cents');
    const balance = Number(bill.amount_cents) - paid;
    const due = String(bill.due_date);
    paidByBill.set(bill.id, paid);
    if (balance > 0 && due <= horizon) {
      const lease = String(bill.tenancy_id),
        section = due < day ? 'now' : 'soon';
      reminders.push({ id: bill.id, lease, due, cents: balance, section });
      const key = section + '-' + lease;
      totals.set(key, (totals.get(key) ?? 0) + balance);
    }
  }
  const leaseTotals = new Map<string, { billed: number; paid: number }>();
  for (const lease of leases) {
    const bills = byLease(lease.id);
    const paid = bills.reduce((total, b) => total + paidByBill.get(b.id)!, 0);
    check(Number.isSafeInteger(paid), 'money');
    leaseTotals.set(lease.id, { billed: sum(bills, 'amount_cents'), paid });
  }
  const snapshot = schedule(entries, day);
  const changesByLease = group(snapshot.changes, 'tenancyId');
  for (const lease of leases) {
    const history = changesByLease(lease.id);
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
  function reminderGroups(section: 'now' | 'soon') {
    const remindersByLease = group(
      reminders.filter((bill) => bill.section === section),
      'lease',
    );
    const groups = [];
    for (const { id, label } of leases) {
      const bills = remindersByLease(id);
      if (!bills.length) continue;
      bills.sort(
        (a, b) =>
          a.due.localeCompare(b.due) ||
          String(byBill.get(a.id)!.kind).localeCompare(String(byBill.get(b.id)!.kind)),
      );
      groups.push({
        id,
        label: String(label),
        subtotal: totals.get(section + '-' + id),
        first: bills[0]!.due,
        ids: bills.map((b) => b.id),
      });
    }
    return groups.sort(
      (a, b) => a.first.localeCompare(b.first) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
    );
  }
  const preview = await previewGeneration({ readGeneration: async () => snapshot }, new Date(capturedAt));
  return {
    paid: paidByBill,
    leases: leaseTotals,
    occupancy,
    groups: { now: reminderGroups('now'), soon: reminderGroups('soon') },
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

export type CheckedRecords = {
  bundle: { checksum: string; capturedAt: string; day: string };
  entries: Entry[];
  expected: Awaited<ReturnType<typeof calculate>>;
};
