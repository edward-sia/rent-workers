import { isWithinTenancy, resolveDueDate, scheduledAmount } from '@rent/tenancy';
import type { RentalStore } from './store';
import type { Row, Charge, RentBill } from './types';

/** Compute exactly what would be issued, without access to writes or notifications. */
export async function previewGeneration(store: Pick<RentalStore, 'readGeneration'>, now: Date) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const year = next.getUTCFullYear();
  const month = String(next.getUTCMonth() + 1).padStart(2, '0');
  const period = `${year}-${month}`;

  const { tenancies, existing, changes } = await store.readGeneration(period);
  if (changes && existing.some(({ fields }) =>
    !fields.Tenancy?.length && (fields.Period || !fields.Type || fields.Type === 'Rent'))) {
    throw new Error('Unlinked bill');
  }
  const byTenancy = new Map<string, Row<Charge>[]>();
  for (const charge of existing) {
    for (const id of charge.fields.Tenancy ?? []) {
      const bills = byTenancy.get(id) ?? [];
      bills.push(charge);
      byTenancy.set(id, bills);
    }
  }

  const planned: RentBill[] = [];
  const existed: string[] = [];
  const outside: string[] = [];
  const pending: ({ conflict: string } | { bill: RentBill })[] = [];

  for (const tenancy of tenancies) {
    const label = tenancy.fields.Label;

    const bills = byTenancy.get(tenancy.id) ?? [];
    const dueDate = resolveDueDate(tenancy.fields, year, month);
    let rent = tenancy.fields['Monthly Rent'] ?? 0;
    if (changes) {
      try {
        rent = scheduledAmount(tenancy.fields, dueDate, bills, changes.filter(c => c.tenancyId === tenancy.id));
      } catch {
        pending.push({ conflict: tenancy.id });
        continue;
      }
    }
    if (bills.some(bill => !changes || bill.fields.Period === period)) {
      existed.push(tenancy.id);
      continue;
    }

    if (!isWithinTenancy(dueDate, tenancy.fields)) {
      outside.push(tenancy.id);
      continue;
    }

    const cents = Math.round(rent * 100);
    const bill = {
      tenancyId: tenancy.id, tenancyLabel: label, period, dueDate,
      amountCents: cents, ...(cents / 100 !== rent ? { legacyAmount: rent } : {}),
    };
    planned.push(bill);
    pending.push({ bill });
  }
  return { period, bills: planned, existed, outside, pending };
}
