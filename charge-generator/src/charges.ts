import {
  AirtableClient,
  type AirtableRecord,
  type Charge,
  ChargeSchema,
  RentChangeSchema,
  rentChangesTable,
  toRentChange,
  TABLES,
  type Tenancy,
  TenancySchema,
} from '@rent/airtable-client';
import {
  buildRentCharge, calendarTime, effectiveRent, isHistoricalBond, isWithinTenancy, periodOf,
  resolveDueDate, resolveSchedule, validateBillPeriod, type RentChange,
} from '@rent/tenancy';
import { notifyDiscord } from './discord';

export interface ChargesEnv {
  RENT_CHANGES_TABLE_ID?: string;
  AIRTABLE_TOKEN: string;
  AIRTABLE_BASE_ID: string;
  DISCORD_WEBHOOK_URL: string;
}

export async function generateCharges(env: ChargesEnv, now = new Date()): Promise<void> {
  const client = new AirtableClient(env);

  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const year = next.getUTCFullYear();
  const month = String(next.getUTCMonth() + 1).padStart(2, '0');
  const period = `${year}-${month}`;

  let tenancies: AirtableRecord<Tenancy>[];
  let existing: AirtableRecord<Charge>[];
  let changes: RentChange[] | undefined;
  try {
    const table = rentChangesTable(env);
    tenancies = await client.fetchAll(
      TABLES.TENANCIES,
      TenancySchema,
      {
        fields: ['Label', 'Monthly Rent', 'Start Date', 'End Date', 'Due Day', ...(table ? ['Frequency'] : [])],
        filterByFormula: 'OR({End Date} = BLANK(), IS_AFTER({End Date}, TODAY()))',
      },
    );

    existing = await client.fetchAll(
      TABLES.CHARGES,
      ChargeSchema,
      // A period filter hides mislabelled bills and older links from One-off/Restore.
      table ? { fields: ['Label', 'Period', 'Tenancy', 'Due Date', 'Type'] } : {
        fields: ['Label', 'Period', 'Tenancy'],
        filterByFormula: `{Period} = "${period}"`,
      },
    );
    if (table) {
      changes = (await client.fetchAll(table, RentChangeSchema, {
        fields: ['Effective Date', 'Tenancy', 'Type', 'Previous Amount', 'New Amount', 'Charge', 'Reason'],
      })).map(toRentChange);
      if (existing.some(({ fields }) => !fields.Tenancy?.length && (fields.Period || !fields.Type || fields.Type === 'Rent'))) {
        throw new Error('Unlinked bill');
      }
    }
  } catch (e) {
    const reason = summarizeAirtableFailure(e);
    const msg = `Airtable read failed${reason ? ` (${reason})` : ''}`;
    console.error(`[${period}] ${msg}`);
    await notifyDiscord(env.DISCORD_WEBHOOK_URL, period, { created: [], existed: [], outside: [], errors: [msg] });
    throw new Error(msg);
  }

  const byTenancy = new Map<string, AirtableRecord<Charge>[]>();
  for (const charge of existing) {
    for (const id of charge.fields.Tenancy ?? []) {
      const bills = byTenancy.get(id) ?? [];
      bills.push(charge);
      byTenancy.set(id, bills);
    }
  }

  const created: string[] = [];
  const existed: string[] = [];
  const outside: string[] = [];
  const errors: string[] = [];

  for (const tenancy of tenancies) {
    const label = tenancy.fields.Label;

    const bills = byTenancy.get(tenancy.id) ?? [];
    const dueDate = resolveDueDate(tenancy.fields, year, month);
    let rent = tenancy.fields['Monthly Rent'] ?? 0;
    if (changes) {
      try {
        rent = scheduledAmount(tenancy.fields, dueDate, bills, changes.filter(c => c.tenancyId === tenancy.id));
      } catch {
        errors.push(`tenancy ${tenancy.id}: check rent history, dates and bill links`);
        continue;
      }
    }
    if (bills.some(bill => !changes || bill.fields.Period === period)) {
      existed.push(`tenancy ${tenancy.id}`);
      continue;
    }

    if (!isWithinTenancy(dueDate, tenancy.fields)) {
      outside.push(`tenancy ${tenancy.id}`);
      continue;
    }

    try {
      const charge = await client.create(
        TABLES.CHARGES,
        ChargeSchema,
        buildRentCharge({
          tenancyId: tenancy.id,
          tenancyLabel: label,
          period,
          dueDate,
          amount: rent,
        }),
      );
      created.push(`tenancy ${tenancy.id} → charge ${charge.id} due ${dueDate}`);
    } catch (e) {
      const reason = summarizeAirtableFailure(e);
      const msg = `tenancy ${tenancy.id}: Airtable create failed${reason ? ` (${reason})` : ''}`;
      errors.push(msg);
      console.error(
        `[charge error] period=${period} tenancy=${tenancy.id} status=${reason ?? 'failed'}`,
      );
    }
  }

  const discordOk = await notifyDiscord(env.DISCORD_WEBHOOK_URL, period, { created, existed, outside, errors });

  if (errors.length > 0) {
    console.error(`[${period}] ERRORS:\n${errors.join('\n')}`);
  }
  console.log(
    `[${period}] created=${created.length} skipped=${existed.length} outside=${outside.length} ` +
      `errors=${errors.length} discord=${discordOk}`,
  );
}

function summarizeAirtableFailure(e: unknown): string | undefined {
  const message = e instanceof Error ? e.message : String(e);
  return message.match(/\bHTTP\s+\d{3}\b/)?.[0]
    ?? (message.includes('Airtable schema mismatch') ? 'schema mismatch' : undefined);
}

/** Never guess whether an ambiguous legacy bill already covers this run. */
function scheduledAmount(tenancy: Tenancy, due: string, bills: AirtableRecord<Charge>[], changes: RentChange[]): number {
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
