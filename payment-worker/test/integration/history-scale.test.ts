import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bucketOutstandingCharges } from '../../src/outstanding';
import { formatReminderMessages } from '../../src/reminder';
import { CHARGES, PAYMENTS, TENANCIES } from './helpers';
import { useWalkthroughClock, walkthrough } from './portfolio-lifecycle-fixture';

beforeEach(useWalkthroughClock);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Ten years ending in December 2026. Each unit owes one November and one December rent.
const months = Array.from(
  { length: 120 },
  (_, i) => 2017 + Math.floor(i / 12) + '-' + String((i % 12) + 1).padStart(2, '0'),
);

it('P02 P03 groups 12,000 bills and sends every outstanding row once in date order', () => {
  const tenancies = Array.from({ length: 100 }, (_, i) => ({
    id: 'recLease' + i,
    fields: { Label: 'Unit ' + String(i).padStart(3, '0') },
  }));
  const charges = tenancies.flatMap(({ id }, i) =>
    months.map((month, j) => ({
      id: id + 'M' + j,
      fields: {
        Label: month,
        Tenancy: [id],
        'Due Date': month + '-01',
        Type: 'Rent',
        Amount: 900 + i,
        Balance: j < 118 ? 0 : 900 + i,
      },
    })),
  );
  const result = bucketOutstandingCharges({
    today: '2026-12-09',
    horizonDays: 14,
    tenancies,
    charges: charges.reverse(),
  });
  expect(result.payNowTotal).toBe(189900);
  expect(result.dueSoon).toEqual([]);
  const messages = formatReminderMessages(result);
  expect(messages.length).toBeGreaterThan(1);
  expect(messages.every((m) => m.length <= 3900)).toBe(true);
  const expected = tenancies.flatMap(({ fields }, i) => [
    fields.Label + ' - subtotal $1,' + (800 + i * 2) + '.00',
    '• 2026-11-01 Rent · $' + (900 + i) + '.00',
    '• 2026-12-01 Rent · $' + (900 + i) + '.00',
  ]);
  expect(messages.join('\n').split('\n').filter(Boolean)).toEqual([
    'Pay now - subtotal $189,900.00',
    ...expected,
  ]);
});

const history = (d1: boolean) => async () => {
  const t = walkthrough(d1 ? 'd1' : undefined);
  const bills = t.records(CHARGES);
  const receipts = t.records(PAYMENTS);
  bills.length = receipts.length = 0;
  t.records(TENANCIES)[0]!.fields['Start Date'] = '2017-01-01';
  for (const month of months) {
    const id = 'recRent' + month;
    bills.push({
      id,
      fields: {
        Label: month,
        Amount: 700,
        Period: month,
        'Due Date': month + '-01',
        Type: 'Rent',
        Tenancy: ['recLease1'],
      },
    });
    receipts.push({
      id: 'recPaid' + month,
      fields: {
        Label: month,
        Charge: [id],
        Amount: 700,
        'Paid Date': month + '-02',
      },
    });
  }
  t.refresh();
  await t.say('/portfolio');
  await t.tap('Example House');
  await t.tap('EX-R1');
  await t.tap('Tenancy records');
  const pages = [t.text()];
  while (t.buttons().includes('Next ›')) {
    expect(pages.length).toBeLessThan(10);
    await t.tap('Next ›');
    pages.push(t.text());
  }
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.every((p) => p.length <= 4096)).toBe(true);
  const rows = pages
    .join('\n')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('Received'));
  expect(rows).toEqual([...months].reverse().map((m) => 'Received $700.00 · ' + m + '-02'));
  for (const page of pages.slice(0, -1).reverse()) {
    await t.tap('Previous');
    expect(t.text()).toBe(page);
  }
  expect(t.writeCount()).toBe(0);
  expect(receipts).toHaveLength(120);
};

it(
  'P01 P05 walks 120 receipts across Airtable and Telegram page boundaries in both directions',
  history(false),
);
it('P01 P05 walks the same 120 receipts on local D1', history(true));

it.each(['airtable', 'd1'] as const)(
  'P01 P02 P03 delivers 200 open bills out of 12,000 through %s',
  async (backend) => {
    const messages: string[] = [];
    const t = walkthrough(backend === 'd1' ? 'd1' : undefined, ({ deliveries }) => {
      for (const item of deliveries) {
        const { body } = item as { body: { text: string } };
        messages.push(body.text);
      }
    });
    const leases = t.records(TENANCIES),
      bills = t.records(CHARGES),
      payments = t.records(PAYMENTS);
    leases.length = bills.length = payments.length = 0;
    const expected = ['Pay now - subtotal $189,900.00'];
    for (let i = 0; i < 100; i++) {
      const id = 'recUnit' + i,
        label = 'Unit ' + String(i).padStart(3, '0'),
        amount = 900 + i;
      leases.push({
        id,
        fields: { Label: label, 'Monthly Rent': amount, 'Start Date': '2017-01-01', 'Due Day': 1 },
      });
      expected.push(label + ' - subtotal $1,' + (800 + i * 2) + '.00');
      for (const period of months) {
        const ref = id + 'M' + period;
        bills.push({
          id: ref,
          fields: {
            Label: period,
            Type: 'Rent',
            Period: period,
            'Due Date': period + '-01',
            Tenancy: [id],
            Amount: amount,
          },
        });
        if (period < '2026-11')
          payments.push({
            id: 'recPayment' + ref,
            fields: { Label: period, Charge: [ref], Amount: amount, 'Paid Date': period + '-02' },
          });
        else expected.push('• ' + period + '-01 Rent · $' + amount + '.00');
      }
    }
    if (backend === 'airtable') t.refresh();
    await t.say('/reminder');
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.every((m) => m.length <= 3900)).toBe(true);
    expect(messages.join('\n').split('\n').filter(Boolean)).toEqual(expected);
    expect(t.writeCount()).toBe(0);
  },
  45000,
);
