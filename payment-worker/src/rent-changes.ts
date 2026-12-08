import { ChargeSchema, RentChangeSchema, TABLES } from '@rent/airtable-client';
import {
  buildRentCharge,
  effectiveRent,
  eligibleBill,
  hasOverride,
  nextDueDates,
  periodOf,
  previewRentChange,
  resolveSchedule,
  type RentSnapshot,
} from '@rent/tenancy';
import { formatAUD } from './format';
import { canBook, phase, single, type Data, type Review } from './portfolio-data';
import {
  back,
  cancel,
  dateLabel,
  money,
  requireInput,
  type Button,
  type Panel,
  type PortfolioState,
} from './portfolio-view';

const delta = (a: number, b: number) => money(a) + ' → ' + money(b);

export async function tenancyPanel(data: Data, s: PortfolioState): Promise<Panel> {
  const { snapshot: t, title, property } = await data.tenancy(s);
  const schedule = resolveSchedule(t.changes);
  const at = t.start > data.today ? t.start : t.end && t.end < data.today ? t.end : data.today;
  const amount = (day: string) => money(effectiveRent(t.baseCents, schedule, day));
  const ended = !!t.end && t.end <= data.today;
  const text = title + '\n' + property;
  const footer = [back('lease')];
  switch (s.screen) {
    case 'records': {
      const receipts = (await data.payments()).filter(p =>
        p.fields.Charge?.some(id => t.bills.some(b => b.id === id)),
      );
      const lines = [dateLabel(t.start) + ' – ' + (t.end ? dateLabel(t.end) : 'ongoing')];
      for (const b of [...t.bills].sort((a, b) => (b.due ?? '').localeCompare(a.due ?? ''))) {
        lines.push(
          (b.due ?? 'Undated') +
            ' ' +
            b.type +
            ' · ' +
            money(b.balanceCents) +
            ' left of ' +
            money(b.amountCents),
        );
        for (const p of receipts.filter(p => single(p.fields.Charge) === b.id)) {
          requireInput(p.fields.Amount !== undefined, 'Check payment amounts in Airtable.');
          lines.push(
            '  Received ' + formatAUD(p.fields.Amount) + ' · ' + (p.fields['Paid Date'] ?? 'undated'),
          );
        }
      }
      return { text, lines, footer };
    }
    case 'history': {
      const lines = [...t.changes]
        .sort((a, b) => b.createdTime.localeCompare(a.createdTime))
        .map(
          c =>
            dateLabel(c.effectiveDate) +
            ' · ' +
            c.type +
            ' · ' +
            delta(c.previousCents, c.newCents) +
            (c.reason ? ' · ' + c.reason : ''),
        );
      const choices: Button[] = ended
        ? []
        : schedule
            .filter(r => r.from > data.today && (!t.end || r.from <= t.end))
            .map(r => ['Ongoing · ' + dateLabel(r.from) + ' · ' + money(r.cents), 'change:' + r.from]);
      return {
        text: text + '\nRent changes',
        lines: lines.length ? lines : ['No changes yet.'],
        choices,
        footer,
      };
    }
    case 'change': {
      const d = s.effectiveDate!;
      requireInput(
        !ended && d > data.today && schedule.some(r => r.from === d),
        'That scheduled change is no longer available.',
      );
      return {
        text: text + '\nFrom ' + dateLabel(d) + ' · ' + amount(d),
        choices: [
          ['Replace', 'ongoing:' + d],
          ['Cancel scheduled change', 'cancelRate:' + d],
        ],
        footer: [back('history'), cancel],
      };
    }
    case 'dates': {
      const dates = nextDueDates(t.start, t.end, t.dueDay, data.today, 3);
      const choices: Button[] = dates
        .slice(0, 2)
        .map(d => [
          dateLabel(d) +
            ' · ' +
            amount(d) +
            (t.bills.some(b => b.due === d && b.type === 'Rent') ? ' · Issued' : ' · Scheduled'),
          'ongoing:' + d,
        ]);
      if (dates.length > 2) choices.push(['Later date', 'date']);
      return {
        text:
          text +
          (choices.length
            ? '\nWhich bill should use the new monthly rent first?'
            : '\nNo upcoming regular due dates.'),
        choices,
        footer: [...footer, cancel],
      };
    }
    case 'bills': {
      const choices: Button[] = t.bills
        .filter(b => eligibleBill(t, b, data.today))
        .sort((a, b) => a.due!.localeCompare(b.due!))
        .map(b => [
          dateLabel(b.due!) +
            ' · ' +
            money(b.amountCents) +
            (hasOverride(t.changes, b.id) ? ' · Adjusted' : ''),
          'bill:' + b.id,
        ]);
      return {
        text:
          text +
          (choices.length
            ? '\nChoose an unpaid rent bill.'
            : '\nNo eligible unpaid rent bills. Paid, past and part-month bills are protected.'),
        choices,
        footer: [...footer, cancel],
      };
    }
    case 'bill': {
      const b = selectedBill(t, s.chargeId!, data.today);
      const adjusted = hasOverride(t.changes, b.id);
      return {
        text:
          text + '\n' + dateLabel(b.due!) + ' · ' + money(b.amountCents) + '\nScheduled · ' + amount(b.due!),
        choices: adjusted
          ? [
              ['Revise amount', 'one:' + b.due],
              ['Restore scheduled amount', 'restoreBill:' + b.due],
            ]
          : [['Adjust amount', 'one:' + b.due]],
        footer: [back('bills'), cancel],
      };
    }
  }
  const next = schedule.find(r => r.from > at && (!t.end || r.from <= t.end));
  const lines = [
    (ended ? 'Last' : t.start > data.today ? 'Starting' : 'Current') + ' monthly rent · ' + amount(at),
    'Airtable baseline · ' + money(t.baseCents),
  ];
  if (next) lines.push('From ' + dateLabel(next.from) + ' · ' + money(next.cents));
  lines.push('Start date · ' + dateLabel(t.start));
  if (t.end) lines.push('End date · ' + dateLabel(t.end));
  const choices: Button[] = ended
    ? []
    : [
        ['Change rent', 'dates'],
        ['Adjust one bill', 'bills'],
      ];
  choices.push(['Rent changes', 'history'], ['Tenancy records', 'records'], ['Room settings', 'settings']);
  const { r, leases } = await data.room(s);
  for (const other of leases) {
    if (other.id === t.tenancyId || phase(other.fields, data.today) !== 'upcoming') continue;
    choices.push(['Upcoming tenancy · ' + dateLabel(other.fields['Start Date']!), 'lease:' + other.id]);
  }
  if (leases.some(x => x.id !== t.tenancyId && phase(x.fields, data.today) === 'former'))
    choices.push(['Former tenancies', 'former']);
  if (!ended && t.end && canBook(r.fields, leases)) choices.push(['Move tenant in', 'movein']);
  return { text, lines, choices, footer: [['‹ Property', 'property']] };
}

export function selectedBill(t: RentSnapshot, id: string, today: string) {
  const b = t.bills.find(x => x.id === id);
  requireInput(b && eligibleBill(t, b, today), 'That bill can no longer be adjusted. Review the tenancy.');
  return b;
}

export async function rentReview(data: Data, s: PortfolioState): Promise<Review> {
  const { snapshot: t, title, property, tenancyLabel, renterId } = await data.tenancy(s);
  const intent = s.draft!.intent!;
  // A broken link can hide an issued bill from the tenancy snapshot.
  if (!intent.chargeId)
    requireInput(
      !(await data.charges()).some(
        ({ fields: b }) => !b.Tenancy?.length && (b.Period || !b.Type || b.Type === 'Rent'),
      ),
      'Check unlinked rent bills in Airtable before changing the schedule.',
    );
  const result = previewRentChange(t, intent, data.today, data.utc);
  requireInput(!result.conflicts.length, result.conflicts.join('\n'));
  const { previousCents, newCents, updates, missing, next, boundary } = result;
  const fields = RentChangeSchema.parse({
    'Effective Date': intent.effectiveDate,
    Tenancy: [t.tenancyId],
    Type: intent.type,
    'Previous Amount': previousCents / 100,
    'New Amount': newCents / 100,
    ...(intent.chargeId ? { Charge: [intent.chargeId] } : {}),
    ...(intent.reason ? { Reason: intent.reason } : {}),
  });
  const lines = [
    property,
    intent.type + ' · ' + dateLabel(intent.effectiveDate) + ' · ' + delta(previousCents, newCents),
  ];
  if (intent.reason) lines.push('Reason · ' + intent.reason);
  const review: Review = {
    title: 'Review · ' + title,
    lines,
    confirm: intent.chargeId ? 'Confirm adjustment' : 'Confirm change',
    identity: JSON.stringify([
      fields,
      renterId,
      tenancyLabel,
      t.start,
      t.end,
      t.dueDay,
      data.today,
      data.utc,
      updates,
      missing,
      t.changes,
    ]),
    steps: [
      {
        method: 'POST',
        label: 'Rent change',
        write: async () => {
          const saved = await data.client.create(data.tables.RENT_CHANGES, RentChangeSchema, fields);
          requireInput(
            saved.createdTime &&
              single(saved.fields.Tenancy) === t.tenancyId &&
              saved.fields.Type === intent.type &&
              saved.fields['New Amount'] === newCents / 100 &&
              saved.fields['Previous Amount'] === previousCents / 100 &&
              saved.fields['Effective Date'] === intent.effectiveDate &&
              saved.fields.Charge?.[0] === intent.chargeId &&
              saved.fields.Reason === intent.reason,
            'Check the saved rent change.',
          );
          return saved.id;
        },
      },
    ],
  };
  for (const b of updates) {
    lines.push('Update ' + dateLabel(b.due) + ' · ' + delta(b.previousCents, b.newCents));
    review.steps.push({
      method: 'PATCH',
      label: 'Rent ' + b.due,
      write: async () => {
        const saved = await data.client.update(TABLES.CHARGES, ChargeSchema, b.id, {
          Amount: b.newCents / 100,
        });
        requireInput(
          saved.fields.Amount === b.newCents / 100 &&
            single(saved.fields.Tenancy) === t.tenancyId &&
            saved.fields['Due Date'] === b.due &&
            saved.fields.Balance === b.newCents / 100,
          'Verify the revised balance.',
        );
        return saved.id;
      },
    });
  }
  for (const b of missing) {
    lines.push('Create missing rent · ' + dateLabel(b.due) + ' · ' + money(b.cents));
    const charge = buildRentCharge({
      tenancyId: t.tenancyId,
      tenancyLabel,
      period: periodOf(b.due),
      dueDate: b.due,
      amount: b.cents / 100,
    });
    review.steps.push({
      method: 'POST',
      label: 'Missing rent ' + b.due,
      write: async () => {
        const saved = await data.client.create(TABLES.CHARGES, ChargeSchema, charge);
        requireInput(
          single(saved.fields.Tenancy) === t.tenancyId &&
            saved.fields.Amount === charge.Amount &&
            saved.fields.Period === charge.Period &&
            saved.fields.Type === 'Rent' &&
            saved.fields['Due Date'] === b.due &&
            saved.fields.Balance === charge.Amount,
          'Verify the new bill.',
        );
        return saved.id;
      },
    });
  }
  if (!updates.length && !missing.length) lines.push('No issued bills change.');
  if (next) lines.push('Following bill · ' + dateLabel(next.due) + ' · ' + money(next.cents));
  if (boundary)
    lines.push('Later rate preserved · ' + dateLabel(boundary.from) + ' · ' + money(boundary.cents));
  lines.push('Airtable baseline stays ' + money(t.baseCents) + '.');
  return review;
}
