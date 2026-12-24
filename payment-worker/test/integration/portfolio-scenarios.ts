import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { expect } from 'vitest';
import generator from '../../../charge-generator/test/index';
import { CHARGES, PAYMENTS, ROOMS, TENANCIES, TENANTS } from './helpers';
import { CHANGES, PROPERTIES, type walkthrough } from './portfolio-lifecycle-fixture';

const today = '2026-12-09';
const january = '2027-01-09';
const name = 'Demo Alex';
const label = 'DEMO-R1 Demo Alex';
type Trial = ReturnType<typeof walkthrough>;

async function openRoom(t: Trial, code = 'DEMO-R1') {
  await t.say('/portfolio');
  await t.tap('Demo Lane');
  await t.tap(code);
}

function expectBill(t: Trial, amount: number, balance = amount) {
  expect(t.added(CHARGES)).toHaveLength(1);
  expect(t.row(CHARGES)).toMatchObject({
    fields: {
      Tenancy: [t.createdId(TENANCIES)],
      Type: 'Rent',
      Period: '2026-12',
      'Due Date': today,
      Amount: amount,
      Balance: balance,
      'Amount Paid': amount - balance,
      Payments: t.added(PAYMENTS).map((p) => p.id),
    },
  });
  expect(t.row(TENANCIES).fields).toMatchObject({
    'Monthly Rent': 900,
    Balance: balance,
    Charges: [t.createdId(CHARGES)],
    'Rent Changes': t.added(CHANGES).map((c) => c.id),
  });
}

async function pay(t: Trial, amount: number, full: boolean) {
  await t.say('/pay');
  await t.tap(label);
  await t.tap('2026-12');
  if (full) await t.tap('Use $600.00');
  else await t.say(String(amount));
  await t.tap('Cash');
  await t.tap('Today');
  expect(t.text()).toContain('$' + amount + '.00');
  await t.tap('Confirm', ['POST ' + PAYMENTS]);
  expect(t.text()).toContain('Payment recorded');
  expect(t.added(PAYMENTS).at(-1)?.fields).toMatchObject({
    Charge: [t.createdId(CHARGES)],
    Amount: amount,
    Method: 'Cash',
    'Paid Date': today,
  });
}

export const steps: [string, (t: Trial) => Promise<void>][] = [
  [
    '01 browse the existing property, room, records and rent history without writes',
    async (t) => {
      expect(t.counts()).toEqual([1, 3, 4, 4, 15, 4, 0]);
      await t.say('/portfolio');
      expect(t.text()).toContain('My Portfolio');
      await t.tap('Example House');
      await t.tap('EX-R1');
      expect(t.text()).toContain('Resident 1');
      expect(t.text()).toContain('$700.00');
      await t.tap('Tenancy records');
      expect(t.text()).toContain('Received');
      await t.tap('Back');
      await t.tap('Rent changes');
      expect(t.text()).toContain('No changes yet');
    },
  ],
  [
    '02 create a property only after review',
    async (t) => {
      await t.say('/portfolio');
      await t.tap('Add property');
      await t.say('Demo Lane');
      await t.tap('By room');
      expect(t.text()).toContain('Demo Lane');
      expect(t.added(PROPERTIES)).toHaveLength(0);
      await t.tap('Save property', ['POST ' + PROPERTIES]);
      expect(t.row(PROPERTIES).fields).toMatchObject({ Name: 'Demo Lane', 'Rental Mode': 'By room' });
      expect(t.added(ROOMS)).toHaveLength(0);
      expect(t.counts()).toEqual([2, 3, 4, 4, 15, 4, 0]);
    },
  ],
  [
    '03 save one linked room and cancel a second without losing the first',
    async (t) => {
      await t.tap('Add room');
      await t.tap('Use DEMO-R1');
      await t.say('900');
      await t.tap('Save room', ['POST ' + ROOMS]);
      await t.tap('Add another room');
      await t.say('DEMO-R2');
      await t.tap('Cancel');
      expect(t.added(ROOMS)).toHaveLength(1);
      expect(t.row(ROOMS).fields).toMatchObject({
        Code: 'DEMO-R1',
        Property: [t.createdId(PROPERTIES)],
        'Default Rent': 900,
        Status: 'Vacant',
      });
      expect(t.row(PROPERTIES).fields.Rooms).toEqual([t.createdId(ROOMS)]);
      expect(t.counts()).toEqual([2, 4, 4, 4, 15, 4, 0]);
    },
  ],
  [
    '04 move in with regular rent and no bond',
    async (t) => {
      await openRoom(t);
      await t.tap('Move tenant in');
      await t.say(name);
      await t.tap('Skip');
      await t.tap('Use $900.00');
      await t.tap('Today');
      await t.tap('Regular monthly from start date');
      await t.tap('No bond');
      expect(t.text()).toContain('Confirm Move-In');
      await t.tap('Confirm', ['POST ' + TENANTS, 'POST ' + TENANCIES, 'POST ' + CHARGES, 'PATCH ' + ROOMS]);
      expect(t.text()).toContain('Move-in saved');
      expect(t.row(TENANTS).fields.Name).toBe(name);
      expect(t.row(TENANCIES).fields).toMatchObject({
        Label: label,
        Room: [t.createdId(ROOMS)],
        Tenant: [t.createdId(TENANTS)],
        'Start Date': today,
        'Due Day': 9,
        Frequency: 'Monthly',
      });
      expect(t.row(TENANCIES).fields['End Date']).toBeUndefined();
      expect(t.row(ROOMS).fields.Status).toBe('Occupied');
      expectBill(t, 900);
      expect(t.counts()).toEqual([2, 4, 5, 5, 16, 4, 0]);
    },
  ],
  [
    '05 schedule January at $950 without billing early or changing the baseline',
    async (t) => {
      await openRoom(t);
      await t.tap('Change rent');
      await t.tap('9 Jan 2027');
      await t.say('950');
      await t.say('Annual rent review');
      await t.tap('Confirm change', ['POST ' + CHANGES]);
      expectBill(t, 900);
      expect(t.row(ROOMS).fields['Default Rent']).toBe(900);
      expect(t.row(CHANGES).fields).toEqual({
        Tenancy: [t.createdId(TENANCIES)],
        Type: 'Ongoing',
        'Effective Date': january,
        'Previous Amount': 900,
        'New Amount': 950,
        Reason: 'Annual rent review',
      });
      await openRoom(t);
      expect(t.text()).toContain('Current monthly rent · $900.00');
      expect(t.text()).toContain('From 9 Jan 2027 · $950.00');
    },
  ],
  [
    '06 discount only the issued December bill and retain the January rate',
    async (t) => {
      await openRoom(t);
      await t.tap('Adjust one bill');
      await t.tap('9 Dec 2026');
      await t.say('850');
      await t.say('Christmas discount');
      expect(t.text()).toContain('$950.00');
      await t.tap('Confirm adjustment', ['POST ' + CHANGES, 'PATCH ' + CHARGES]);
      expectBill(t, 850);
      expect(t.added(CHANGES)[1]?.fields).toEqual({
        Tenancy: [t.createdId(TENANCIES)],
        Charge: [t.createdId(CHARGES)],
        Type: 'One-off',
        'Effective Date': today,
        'Previous Amount': 900,
        'New Amount': 850,
        Reason: 'Christmas discount',
      });
      await openRoom(t);
      expect(t.text()).toContain('From 9 Jan 2027 · $950.00');
    },
  ],
  [
    '07 restore December, cancel January and retain all four decisions',
    async (t) => {
      await openRoom(t);
      await t.tap('Adjust one bill');
      await t.tap('9 Dec 2026');
      await t.tap('Restore scheduled amount');
      await t.say('End discount');
      await t.tap('Confirm adjustment', ['POST ' + CHANGES, 'PATCH ' + CHARGES]);
      expectBill(t, 900);
      await openRoom(t);
      expect(t.text()).toContain('From 9 Jan 2027 · $950.00');
      await t.tap('Rent changes');
      await t.tap('Ongoing');
      await t.tap('Cancel scheduled change');
      expect(t.text()).toContain('$950.00 → $900.00');
      await t.tap('Confirm change', ['POST ' + CHANGES]);
      expectBill(t, 900);
      const history = t.added(CHANGES).map((r) => r.fields);
      expect(history.map((f) => f.Type)).toEqual(['Ongoing', 'One-off', 'Restore', 'Cancel']);
      expect(history[2]).toEqual({
        Tenancy: [t.createdId(TENANCIES)],
        Charge: [t.createdId(CHARGES)],
        Type: 'Restore',
        'Effective Date': today,
        'Previous Amount': 850,
        'New Amount': 900,
        Reason: 'End discount',
      });
      expect(history[3]).toEqual({
        Tenancy: [t.createdId(TENANCIES)],
        Type: 'Cancel',
        'Effective Date': january,
        'Previous Amount': 950,
        'New Amount': 900,
      });
      expect(t.row(CHARGES).fields['Rent Changes']).toEqual(
        t
          .added(CHANGES)
          .slice(1, 3)
          .map((r) => r.id),
      );
      await openRoom(t);
      expect(t.text()).not.toContain('From 9 Jan');
      await t.tap('Rent changes');
      for (const type of ['Ongoing', 'One-off', 'Restore', 'Cancel']) expect(t.text()).toContain(type);
    },
  ],
  [
    '08 record $300, show $600 in reminders and protect the partially paid bill',
    async (t) => {
      await pay(t, 300, false);
      expectBill(t, 900, 600);
      await t.say('/reminder');
      expect(t.text()).toContain(label + ' - subtotal $600.00');
      await openRoom(t);
      await t.tap('Adjust one bill');
      expect(t.text()).toContain('No eligible unpaid rent bills');
      expect(t.buttons()).not.toContain('9 Dec 2026');
      await t.tap('Cancel');
    },
  ],
  [
    '09 move out today, free the room and preserve debt and history',
    async (t) => {
      await t.say('/moveout');
      await t.tap(label);
      await t.tap('Today');
      expect(t.text()).toContain('$600.00');
      await t.tap('Confirm', ['PATCH ' + TENANCIES, 'PATCH ' + ROOMS]);
      expect(t.text()).toContain('Move-out saved');
      expect(t.added(CHANGES)).toHaveLength(4);
      expect(t.added(PAYMENTS).map((r) => r.fields.Amount)).toEqual([300]);
      expect(t.row(TENANCIES).fields['End Date']).toBe(today);
      expect(t.row(ROOMS).fields.Status).toBe('Vacant');
      expectBill(t, 900, 600);
      await openRoom(t);
      expect(t.text()).toContain('Vacant');
      await t.tap('Former tenancies');
      await t.tap(name);
      expect(t.buttons()).not.toContain('Change rent');
      await t.tap('Tenancy records');
      expect(t.text()).toContain('Received $300.00');
      await t.say('/pay');
      expect(t.buttons()).toContain(label);
      await t.say('/cancel');
    },
  ],
  [
    '10 settle former debt using the full-balance button and clear the reminder',
    async (t) => {
      await pay(t, 600, true);
      expectBill(t, 900, 0);
      expect(t.row(CHARGES).fields.Status).toBe('Paid');
      expect(t.added(PAYMENTS).map((r) => r.fields.Amount)).toEqual([300, 600]);
      expect(t.row(ROOMS).fields.Status).toBe('Vacant');
      await t.say('/reminder');
      expect(t.text()).not.toContain(label);
      expect(t.text()).toContain('Resident 1');
      await t.say('/pay');
      expect(t.buttons()).not.toContain(label);
      await t.say('/cancel');
    },
  ],
  [
    '11 change the default, rename, archive and restore without rewriting history',
    async (t) => {
      const history = structuredClone(t.financialRecords());
      await openRoom(t);
      await t.tap('Room settings');
      await t.tap('Edit default rent');
      await t.say('1000');
      await t.tap('Confirm', ['PATCH ' + ROOMS]);
      expect(t.row(ROOMS).fields['Default Rent']).toBe(1000);
      await openRoom(t);
      await t.tap('Room settings');
      await t.tap('Edit code');
      await t.say('DEMO-A');
      await t.tap('Confirm', ['PATCH ' + ROOMS]);
      expect(t.row(ROOMS).fields.Code).toBe('DEMO-A');
      await openRoom(t, 'DEMO-A');
      await t.tap('Room settings');
      await t.tap('Archive room');
      await t.tap('Confirm', ['PATCH ' + ROOMS]);
      expect(t.row(ROOMS).fields.Status).toBe('Archived');
      await t.say('/portfolio');
      await t.tap('Demo Lane');
      expect(t.buttons()).not.toContain('DEMO-A');
      await t.tap('Archived rooms');
      await t.tap('DEMO-A');
      await t.tap('Restore room');
      await t.tap('Confirm', ['PATCH ' + ROOMS]);
      expect(t.row(ROOMS).fields.Status).toBe('Vacant');
      await t.say('/portfolio');
      await t.tap('Demo Lane');
      await t.tap('Edit property');
      await t.say('Renamed Lane');
      await t.tap('Confirm', ['PATCH ' + PROPERTIES]);
      expect(t.row(PROPERTIES).fields.Name).toBe('Renamed Lane');
      expect(t.row(ROOMS).fields.Property).toEqual([t.createdId(PROPERTIES)]);
      expect(t.financialRecords()).toEqual(history);
      expect(t.counts()).toEqual([2, 4, 5, 5, 16, 6, 4]);
      await t.say('/portfolio');
      await t.tap('Renamed Lane');
      await t.tap('DEMO-A');
      await t.tap('Former tenancies');
      await t.tap(name);
      await t.tap('Tenancy records');
      expect(t.text()).toContain('Received $600.00');
      expect(t.text()).toContain('Received $300.00');
    },
  ],
];

// Replay prerequisites against a fresh base so each numbered case can run on its own.
export async function through(t: Trial, count: number) {
  for (const [title, run] of steps.slice(0, count)) {
    try {
      await run(t);
      t.assertOriginalRecordsUnchanged();
    } catch (error) {
      throw new Error('Walkthrough failed at ' + title, { cause: error });
    }
  }
}

export const januaryCases = [
  { step: 6, amount: 950, outcome: 'honours the future rate despite the December discount' },
  { step: 7, amount: 900, outcome: 'uses the baseline after cancellation' },
  { step: 9, amount: null, outcome: 'skips the departed tenant despite outstanding debt' },
];

export async function generateJanuary(t: Trial, amount: number | null) {
  const december = structuredClone(t.row(CHARGES));
  for (const run of [1, 2]) {
    const before = t.writeCount();
    const ctx = createExecutionContext();
    await generator.scheduled(
      createScheduledController({ scheduledTime: Date.UTC(2026, 11, 15) }),
      t.env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    await t.sync();
    expect(t.notifications()).toBe(run);
    if (run === 2) expect(t.writeCount()).toBe(before);
    expect(t.row(CHARGES)).toEqual(december);
    const future = t
      .added(CHARGES)
      .filter(
        (r) =>
          r.id !== december.id &&
          Array.isArray(r.fields.Tenancy) &&
          r.fields.Tenancy.includes(t.createdId(TENANCIES)),
      );
    expect(future.map((r) => r.fields)).toMatchObject(
      amount === null
        ? []
        : [
            {
              Type: 'Rent',
              Period: '2027-01',
              'Due Date': january,
              Amount: amount,
              Balance: amount,
              Tenancy: [t.createdId(TENANCIES)],
            },
          ],
    );
  }
}
