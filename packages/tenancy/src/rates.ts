import { addMonths, calendarTime, periodOf } from './dates';
import { generatedThrough } from './move-in';

export interface RentChange {
  id?: string;
  tenancyId: string;
  effectiveDate: string;
  type: 'Ongoing' | 'One-off' | 'Cancel' | 'Restore';
  previousCents: number;
  newCents: number;
  chargeId?: string;
  reason?: string;
  createdTime: string;
}

export interface Rate { from: string; cents: number }

function positive(cents: number | undefined): number {
  if (cents === undefined || !Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error('Use a positive amount in whole cents.');
  }
  return cents;
}

function targetsBill(type: RentChange['type']): boolean {
  return type === 'One-off' || type === 'Restore';
}

/** One tenancy per reduction. Airtable list order and record IDs cannot break time ties. */
function latestChanges(changes: RentChange[]) {
  const schedule = new Map<string, RentChange>();
  const overrides = new Map<string, RentChange>();
  const seen = new Set<string>();
  for (const change of changes) {
    const { tenancyId, type, chargeId, effectiveDate, createdTime } = change;
    calendarTime(effectiveDate);
    positive(change.previousCents);
    positive(change.newCents);
    const time = Date.parse(createdTime);
    if (!tenancyId || tenancyId !== changes[0]?.tenancyId || !Number.isFinite(time)
      || targetsBill(type) !== Boolean(chargeId) || (chargeId && !change.reason?.trim())) {
      throw new Error('Check the tenancy and rent change history in Airtable.');
    }
    const records = chargeId ? overrides : schedule;
    const key = chargeId ?? effectiveDate;
    const stamp = `${chargeId ? 'bill' : 'date'}:${key}:${time}`;
    if (seen.has(stamp)) throw new Error('Two changes to the same item share a timestamp. Check Airtable.');
    seen.add(stamp);
    const prior = records.get(key);
    if (!prior || Date.parse(prior.createdTime) < time) records.set(key, change);
  }
  const rates = [...schedule.values()]
    .filter(change => change.type === 'Ongoing')
    .map(change => ({ from: change.effectiveDate, cents: change.newCents }))
    .sort((a, b) => a.from.localeCompare(b.from));
  return { rates, overrides };
}

export function resolveSchedule(changes: RentChange[]): Rate[] {
  return latestChanges(changes).rates;
}

export function hasOverride(changes: RentChange[], chargeId: string): boolean {
  return latestChanges(changes).overrides.get(chargeId)?.type === 'One-off';
}

export function effectiveRent(baseCents: number, rates: Rate[], due: string): number {
  calendarTime(due);
  let cents = positive(baseCents);
  let from = '';
  for (const rate of rates) {
    if (rate.from <= due && rate.from > from) {
      from = rate.from;
      cents = positive(rate.cents);
    }
  }
  return cents;
}

/** Full first rent can fall on days 29–31. A part-month first bill is excluded below. */
export function regularDue(start: string, dueDay: number, period: string): string {
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) throw new Error('Check the tenancy due day.');
  return period === periodOf(start) ? start : `${period}-${String(dueDay).padStart(2, '0')}`;
}

function partMonth(start: string, dueDay: number, due: string): boolean {
  return due === start && dueDay === 1 && !start.endsWith('-01');
}

export function nextDueDates(start: string, end: string | undefined, dueDay: number, today: string, count: number): string[] {
  calendarTime(start);
  calendarTime(today);
  if (end !== undefined && calendarTime(end) < calendarTime(start)) throw new Error('Check the tenancy end date.');
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid number of bills');
  const dates: string[] = [];
  let period = periodOf(today > start ? today : start);
  while (dates.length < count) {
    const due = regularDue(start, dueDay, period);
    if (end && due > end) break;
    if (due >= today && !partMonth(start, dueDay, due)) dates.push(due);
    period = addMonths(period, 1);
  }
  return dates;
}

export interface RentBill {
  id: string;
  tenancyId: string;
  type: string;
  period?: string;
  due?: string;
  amountCents: number;
  balanceCents: number;
  hasPayments?: boolean;
  status?: string;
}

export interface RentSnapshot {
  tenancyId: string;
  start: string;
  end?: string;
  dueDay: number;
  baseCents: number;
  changes: RentChange[];
  bills: RentBill[];
}

export type RentIntent = Pick<RentChange, 'type' | 'effectiveDate' | 'chargeId' | 'reason'> & { newCents?: number };
type PricedBill = { due: string; cents: number };
export interface RentReview {
  previousCents: number;
  newCents: number;
  updates: { id: string; due: string; previousCents: number; newCents: number }[];
  missing: PricedBill[];
  next?: PricedBill;
  boundary?: Rate;
  conflicts: string[];
}

/** Either month could identify an issued bill. Only tolerate a mismatch wholly before the window. */
export function validateBillPeriod(period: string, due: string, firstPeriod: string): void {
  calendarTime(due);
  const duePeriod = periodOf(due);
  if (period === duePeriod) return;
  calendarTime(period + '-01');
  if (period >= firstPeriod || duePeriod >= firstPeriod) {
    throw new Error('Check inconsistent rent periods in Airtable.');
  }
}

/** Some older bonds carry a rent period. Only exclude them when both months are safely past. */
export function isHistoricalBond(
  type: string | undefined, period: string | undefined, due: string | undefined, firstPeriod: string,
): boolean {
  if (type !== 'Bond' || !period || !due) return false;
  calendarTime(period + '-01');
  calendarTime(due);
  return period < firstPeriod && periodOf(due) < firstPeriod;
}

function checkSnapshot(snapshot: RentSnapshot, today: string) {
  const { tenancyId, changes, bills, start, dueDay } = snapshot;
  const history = latestChanges(changes);
  const firstPeriod = periodOf(today);
  const periods = new Map<string, RentBill>();
  for (const bill of bills) {
    if (!bill.id || bill.tenancyId !== tenancyId) throw new Error('Check the bill links in Airtable.');
    if (bill.type !== 'Rent' && bill.type && !bill.period) continue;
    if (isHistoricalBond(bill.type, bill.period, bill.due, firstPeriod)) continue;
    if (bill.type !== 'Rent' || !bill.period || !bill.due || periods.has(bill.period)) {
      throw new Error('Check duplicate, missing or inconsistent rent periods in Airtable.');
    }
    validateBillPeriod(bill.period, bill.due, firstPeriod);
    periods.set(bill.period, bill);
  }
  for (const change of changes) {
    const due = change.effectiveDate;
    const bill = periods.get(periodOf(due));
    if (change.tenancyId !== tenancyId || due < start || due !== regularDue(start, dueDay, periodOf(due))
      || partMonth(start, dueDay, due) || (change.chargeId && (bill?.id !== change.chargeId || bill.due !== due || bill.type !== 'Rent'))) {
      throw new Error('Check rent change dates and links in Airtable.');
    }
  }
  return { ...history, periods };
}

function checkBill(snapshot: RentSnapshot, history: ReturnType<typeof checkSnapshot>, bill: RentBill, due: string, ongoing: boolean) {
  if (bill.type !== 'Rent' || bill.due !== due || bill.hasPayments || bill.amountCents !== bill.balanceCents
    || (bill.status !== undefined && !['Due', 'Unpaid', 'Overdue'].includes(bill.status))) {
    throw new Error(`${due} is protected. Only unpaid regular rent can change.`);
  }
  const decision = history.overrides.get(bill.id);
  const override = decision?.type === 'One-off';
  if (ongoing && override) throw new Error(`Restore the one-off adjustment for ${due} first.`);
  const expected = override ? decision.newCents : effectiveRent(snapshot.baseCents, history.rates, due);
  if (bill.amountCents !== expected) throw new Error(`The bill for ${due} disagrees with the recorded rent. Check Airtable.`);
}

export function eligibleBill(snapshot: RentSnapshot, bill: RentBill, today: string): boolean {
  try {
    const history = checkSnapshot(snapshot, today);
    const current = bill.due && history.periods.get(periodOf(bill.due));
    if (!current || current.id !== bill.id || !current.due || current.due < today || (snapshot.end && today >= snapshot.end)
      || nextDueDates(snapshot.start, snapshot.end, snapshot.dueDay, current.due, 1)[0] !== current.due) return false;
    checkBill(snapshot, history, current, current.due, false);
    return true;
  } catch {
    return false;
  }
}

/** A conflict invalidates the entire review. Never return a partial set of writes. */
export function previewRentChange(snapshot: RentSnapshot, intent: RentIntent, today: string, todayUtc: string): RentReview {
  try {
    return review(snapshot, intent, today, todayUtc);
  } catch (error) {
    return {
      previousCents: 0, newCents: 0, updates: [], missing: [],
      conflicts: [error instanceof Error ? error.message : 'Check the agreement in Airtable.'],
    };
  }
}

function review(snapshot: RentSnapshot, intent: RentIntent, today: string, todayUtc: string): RentReview {
  const { start, end, dueDay, baseCents } = snapshot;
  const { type, effectiveDate: due, chargeId } = intent;
  calendarTime(today);
  calendarTime(todayUtc);
  const [first, following] = nextDueDates(start, end, dueDay, due, 2);
  if (due < today || first !== due || (end && today >= end)) {
    throw new Error('Choose a regular due date today or later within the agreement.');
  }
  const history = checkSnapshot(snapshot, today);
  const { rates, periods, overrides } = history;
  const scheduled = effectiveRent(baseCents, rates, due);
  const boundary = rates.find(rate => rate.from > due);
  const result: RentReview = {
    previousCents: scheduled, newCents: scheduled, updates: [], missing: [], conflicts: [], boundary,
  };
  if (targetsBill(type)) {
    const bill = periods.get(periodOf(due));
    if (!chargeId || bill?.id !== chargeId || !intent.reason?.trim()) {
      throw new Error('Select an existing bill and enter a reason.');
    }
    checkBill(snapshot, history, bill, due, false);
    if (type === 'Restore' && overrides.get(chargeId)?.type !== 'One-off') {
      throw new Error('There is no one-off adjustment to restore.');
    }
    result.previousCents = bill.amountCents;
    result.newCents = type === 'Restore' ? scheduled : positive(intent.newCents);
    result.updates.push({ id: chargeId, due, previousCents: bill.amountCents, newCents: result.newCents });
  } else {
    if (chargeId) throw new Error('An ongoing change cannot target a single bill.');
    if (type === 'Cancel') {
      if (due <= today || !rates.some(rate => rate.from === due)) throw new Error('Select an active future change.');
      result.newCents = effectiveRent(baseCents, rates.filter(rate => rate.from !== due), due);
    } else {
      result.newCents = positive(intent.newCents);
    }
    // An independent later decision ends the affected interval, even if its amount is identical.
    const affected = (date: string) => date >= due && (!end || date <= end) && (!boundary || date < boundary.from);
    for (const [period, bill] of periods) {
      const date = regularDue(start, dueDay, period);
      if (!affected(date)) continue;
      checkBill(snapshot, history, bill, date, true);
      result.updates.push({ id: bill.id, due: date, previousCents: bill.amountCents, newCents: result.newCents });
    }
    result.updates.sort((a, b) => a.due.localeCompare(b.due));
    const horizon = generatedThrough(todayUtc);
    for (let period = periodOf(due); period <= horizon; period = addMonths(period, 1)) {
      const date = regularDue(start, dueDay, period);
      if (affected(date) && !periods.has(period)) result.missing.push({ due: date, cents: result.newCents });
    }
  }
  if ((type === 'Ongoing' || type === 'One-off') && result.previousCents === result.newCents) {
    throw new Error('Enter a different amount.');
  }
  if (following) {
    const issued = periods.get(periodOf(following));
    if (issued && (issued.type !== 'Rent' || issued.due !== following)) throw new Error('Check the following bill in Airtable.');
    const changesNext = !targetsBill(type) && (!boundary || following < boundary.from);
    const cents = changesNext ? result.newCents : issued?.amountCents ?? effectiveRent(baseCents, rates, following);
    result.next = { due: following, cents: positive(cents) };
  }
  return result;
}
