import { calendarTime, periodOf } from './dates';
import { resolveDueDate } from './due-date';
import { effectiveRent, isHistoricalBond, resolveSchedule, validateBillPeriod, type RentChange } from './rates';

interface Agreement {
  Frequency?: string;
  'Start Date'?: string;
  'End Date'?: string;
  'Due Day'?: number;
  'Monthly Rent'?: number;
}

interface IssuedBill {
  id: string;
  fields: { Type?: string; Period?: string; 'Due Date'?: string; Tenancy?: string[] };
}

/** Never guess whether an ambiguous legacy bill already covers this run. */
export function scheduledAmount(tenancy: Agreement, due: string, bills: IssuedBill[], changes: RentChange[]): number {
  if (tenancy.Frequency && tenancy.Frequency !== 'Monthly') throw new Error('Unsupported frequency');
  const start = tenancy['Start Date'];
  const end = tenancy['End Date'];
  if (start) calendarTime(start);
  if (end) calendarTime(end);
  if (start && end && end < start) throw new Error('Inverted dates');

  const periods = new Set<string>();
  const targetPeriod = periodOf(due);
  const rentById = new Map<string, string>();
  for (const { id, fields } of bills) {
    if (fields.Type && fields.Type !== 'Rent' && !fields.Period) continue;
    const date = fields['Due Date'];
    const period = fields.Period;
    if (fields.Tenancy?.length !== 1) throw new Error('Ambiguous bill link');
    if (isHistoricalBond(fields.Type, period, date, targetPeriod)) continue;
    if (fields.Type !== 'Rent' || !date || !period
      || periods.has(period)) throw new Error('Ambiguous bill');
    validateBillPeriod(period, date, targetPeriod);
    periods.add(period);
    // A tolerated historical mismatch still cannot substantiate a linked one-off decision.
    if (periodOf(date) === period) rentById.set(id, date);
  }
  for (const change of changes) {
    const date = change.effectiveDate;
    const regular = resolveDueDate(tenancy, Number(date.slice(0, 4)), date.slice(5, 7));
    // Full first rent can fall after day 28. Part-month first rent cannot be changed.
    const fullFirst = date === start && Number(date.slice(8)) > 28 && regular.endsWith('-28');
    if ((start && date < start) || (date !== regular && !fullFirst)
      || (change.chargeId && rentById.get(change.chargeId) !== date)) throw new Error('Invalid change link or date');
  }
  const baseline = tenancy['Monthly Rent'] ?? 0;
  const cents = Math.round(baseline * 100);
  if (cents / 100 !== baseline) throw new Error('Fractional cents');
  return effectiveRent(cents, resolveSchedule(changes), due) / 100;
}
