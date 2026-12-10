import {
  type AirtableRecord,
  type Charge,
  ChargeSchema,
  TABLES,
  type Tenancy,
  TenancySchema,
} from '@rent/airtable-client';
import { addDaysISO, dueDayFor, nextDueDates, resolveDueDate } from '@rent/tenancy';
import { airtableFor } from './airtable';
import { melbourneDateISO, parseDate } from './format';
import { ReminderTiming } from './reminder-timing';
import type { Env } from './types';

export type ReminderBucket = 'pay_now' | 'due_soon';

export interface ReminderCharge {
  chargeId: string;
  tenancyId: string;
  tenantLabel: string;
  chargeLabel: string;
  rowLabel: string;
  dueDate: string;
  status: Charge['Status'];
  balance: number;
  bucket: ReminderBucket;
}

export interface ReminderTenantGroup {
  tenancyId: string;
  tenantLabel: string;
  subtotal: number;
  charges: ReminderCharge[];
}

export interface ReminderBuckets {
  payNow: ReminderCharge[];
  dueSoon: ReminderCharge[];
  payNowTotal: number;
  dueSoonTotal: number;
}

export interface BucketOutstandingChargesInput {
  today: string;
  horizonDays: number;
  tenancies: AirtableRecord<Tenancy>[];
  charges: AirtableRecord<Charge>[];
}

export async function fetchReminderBuckets(
  env: Env,
  today = melbourneDateISO(),
  horizonDays = 14,
  timing = new ReminderTiming(),
): Promise<ReminderBuckets> {
  const airtable = airtableFor(env);
  const [tenancies, charges] = await Promise.all([
    timing.read('Tenancies', hooks => airtable.fetchAll(TABLES.TENANCIES, TenancySchema, {
      fields: ['Label'],
    }, hooks)),
    timing.read('Charges', hooks => airtable.fetchAll(TABLES.CHARGES, ChargeSchema, {
      fields: ['Label', 'Balance', 'Status', 'Due Date', 'Tenancy', 'Type'],
      filterByFormula: 'NOT({Status} = "Paid")',
    }, hooks)),
  ]);

  return bucketOutstandingCharges({ today, horizonDays, tenancies, charges });
}

export function bucketOutstandingCharges(input: BucketOutstandingChargesInput): ReminderBuckets {
  const horizon = addDaysISO(input.today, input.horizonDays);
  const labels = new Map(input.tenancies.map((tenancy) => [tenancy.id, tenancy.fields.Label]));
  const payNow: ReminderCharge[] = [];
  const dueSoon: ReminderCharge[] = [];

  for (const charge of input.charges) {
    const balance = charge.fields.Balance ?? 0;
    const dueDate = charge.fields['Due Date'];
    const status = charge.fields.Status;

    if (status === 'Paid' || balance <= 0 || !isISODate(dueDate)) continue;

    const isOverdue = dueDate < input.today;
    const isDueSoon = dueDate >= input.today && dueDate <= horizon;
    if (!isOverdue && !isDueSoon) continue;

    const tenancyId = charge.fields.Tenancy?.[0] ?? 'unknown';
    const type = charge.fields.Type?.trim() || 'Rent';
    const row: ReminderCharge = {
      chargeId: charge.id,
      tenancyId,
      tenantLabel: labels.get(tenancyId) ?? (tenancyId === 'unknown' ? 'Unknown tenancy' : tenancyId),
      chargeLabel: charge.fields.Label,
      rowLabel: `${dueDate} ${type}`,
      dueDate,
      status,
      balance,
      bucket: isOverdue ? 'pay_now' : 'due_soon',
    };

    if (row.bucket === 'pay_now') payNow.push(row);
    else dueSoon.push(row);
  }

  payNow.sort(compareReminderCharges);
  dueSoon.sort(compareReminderCharges);

  return {
    payNow,
    dueSoon,
    payNowTotal: sumBalances(payNow),
    dueSoonTotal: sumBalances(dueSoon),
  };
}

export function groupReminderChargesByTenant(charges: ReminderCharge[]): ReminderTenantGroup[] {
  const groups = new Map<string, ReminderTenantGroup>();

  for (const charge of charges) {
    const existing = groups.get(charge.tenancyId);
    if (existing) {
      existing.charges.push(charge);
      existing.subtotal += charge.balance;
    } else {
      groups.set(charge.tenancyId, {
        tenancyId: charge.tenancyId,
        tenantLabel: charge.tenantLabel,
        subtotal: charge.balance,
        charges: [charge],
      });
    }
  }

  return [...groups.values()]
    .map((group) => ({
      ...group,
      charges: [...group.charges].sort(compareReminderCharges),
    }))
    .sort(compareReminderTenantGroups);
}

function nextRentDate(fields: Tenancy, today: string): string | undefined {
  const start = fields['Start Date'];
  const end = fields['End Date'] || undefined;
  if ((start && parseDate(start) !== start) || (end && parseDate(end) !== end)) return;
  const day = fields['Due Day'] ?? (start ? dueDayFor('regular', start) : undefined);
  if (!day) return;

  // With only a due day, start the search at this month's scheduled date.
  const first = start || resolveDueDate(fields, Number(today.slice(0, 4)), today.slice(5, 7));
  if (end && end < first) return;
  return nextDueDates(first, end, day, today, 1)[0];
}

export function sortPaymentTenancies(
  tenancies: AirtableRecord<Tenancy>[],
  charges: AirtableRecord<Charge>[],
  today: string,
): AirtableRecord<Tenancy>[] {
  const earliest = new Map<string, string>();
  for (const { fields } of charges) {
    const due = fields['Due Date'];
    if (fields.Status === 'Paid' || (fields.Balance ?? 0) <= 0 || !due || parseDate(due) !== due) continue;
    for (const id of fields.Tenancy ?? []) {
      const previous = earliest.get(id);
      if (!previous || due < previous) earliest.set(id, due);
    }
  }

  return tenancies.map(tenancy => {
    const owing = (tenancy.fields.Balance ?? 0) > 0;
    const due = owing ? earliest.get(tenancy.id) : nextRentDate(tenancy.fields, today);
    return { tenancy, owing, due };
  }).sort((a, b) =>
    Number(b.owing) - Number(a.owing) ||
    Number(!a.due) - Number(!b.due) ||
    (a.due ?? '').localeCompare(b.due ?? '') ||
    a.tenancy.fields.Label.localeCompare(b.tenancy.fields.Label) ||
    a.tenancy.id.localeCompare(b.tenancy.id),
  ).map(row => row.tenancy);
}

export function listOutstandingChargesForTenancy(
  charges: AirtableRecord<Charge>[],
  tenancyId: string,
): AirtableRecord<Charge>[] {
  return charges
    .filter((charge) => charge.fields.Status !== 'Paid')
    .filter((charge) => (charge.fields.Balance ?? 0) > 0)
    .filter((charge) => charge.fields.Tenancy?.includes(tenancyId))
    .sort((a, b) =>
      String(a.fields['Due Date'] ?? '').localeCompare(String(b.fields['Due Date'] ?? '')) ||
      a.fields.Label.localeCompare(b.fields.Label),
    );
}

function compareReminderCharges(a: ReminderCharge, b: ReminderCharge): number {
  return a.dueDate.localeCompare(b.dueDate) ||
    a.tenantLabel.localeCompare(b.tenantLabel) ||
    a.rowLabel.localeCompare(b.rowLabel);
}

function compareReminderTenantGroups(a: ReminderTenantGroup, b: ReminderTenantGroup): number {
  const aFirstDueDate = a.charges[0]?.dueDate ?? '';
  const bFirstDueDate = b.charges[0]?.dueDate ?? '';

  return aFirstDueDate.localeCompare(bFirstDueDate) ||
    a.tenantLabel.localeCompare(b.tenantLabel) ||
    a.tenancyId.localeCompare(b.tenancyId);
}

function sumBalances(charges: ReminderCharge[]): number {
  return charges.reduce((total, charge) => total + charge.balance, 0);
}

function isISODate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
