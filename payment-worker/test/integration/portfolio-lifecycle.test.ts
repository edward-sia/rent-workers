import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import generator from '../../../charge-generator/src/index';
import { CHARGES, PAYMENTS, ROOMS, TENANCIES, TENANTS } from './helpers';
import { CHANGES, PROPERTIES, walkthrough } from './portfolio-lifecycle-fixture';

const today = '2026-12-09';
const january = '2027-01-09';
const name = 'Demo Alex';
const label = 'DEMO-R1 Demo Alex';
let t: ReturnType<typeof walkthrough>;

beforeEach(() => {
  // Fix the calendar before the 15th. Skip only the bot's 210 ms Airtable spacing and
  // 1050 ms KV spacing. Separate timeout tests exercise real retry and deadline logic.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(today + 'T01:00:00Z') });
  const timer = globalThis.setTimeout;
  vi.stubGlobal('setTimeout', (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    timer(() => fn(...args), ms === 210 || ms === 1050 ? 0 : ms),
  );
  t = walkthrough();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openRoom(code = 'DEMO-R1') {
  await t.say('/portfolio');
  await t.tap('Demo Lane');
  await t.tap(code);
}

function expectBill(amount: number, balance = amount) {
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
      Payments: t.added(PAYMENTS).map(p => p.id),
    },
  });
  expect(t.row(TENANCIES).fields).toMatchObject({
    'Monthly Rent': 900,
    Balance: balance,
    Charges: [t.createdId(CHARGES)],
    'Rent Changes': t.added(CHANGES).map(c => c.id),
  });
}

async function pay(amount: number, full: boolean) {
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

const steps: [string, () => Promise<void>][] = [
  [
    '01 browse the existing property, room, records and rent history without writes',
    async () => {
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
    async () => {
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
    async () => {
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
    async () => {
      await openRoom();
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
      expectBill(900);
      expect(t.counts()).toEqual([2, 4, 5, 5, 16, 4, 0]);
    },
  ],
  [
    '05 schedule January at $950 without billing early or changing the baseline',
    async () => {
      await openRoom();
      await t.tap('Change rent');
      await t.tap('9 Jan 2027');
      await t.say('950');
      await t.say('Annual rent review');
      await t.tap('Confirm change', ['POST ' + CHANGES]);
      expectBill(900);
      expect(t.row(ROOMS).fields['Default Rent']).toBe(900);
      expect(t.row(CHANGES).fields).toEqual({
        Tenancy: [t.createdId(TENANCIES)],
        Type: 'Ongoing',
        'Effective Date': january,
        'Previous Amount': 900,
        'New Amount': 950,
        Reason: 'Annual rent review',
      });
      await openRoom();
      expect(t.text()).toContain('Current monthly rent · $900.00');
      expect(t.text()).toContain('From 9 Jan 2027 · $950.00');
    },
  ],
  [
    '06 discount only the issued December bill and retain the January rate',
    async () => {
      await openRoom();
      await t.tap('Adjust one bill');
      await t.tap('9 Dec 2026');
      await t.say('850');
      await t.say('Christmas discount');
      expect(t.text()).toContain('$950.00');
      await t.tap('Confirm adjustment', ['POST ' + CHANGES, 'PATCH ' + CHARGES]);
      expectBill(850);
      expect(t.added(CHANGES)[1]?.fields).toEqual({
        Tenancy: [t.createdId(TENANCIES)],
        Charge: [t.createdId(CHARGES)],
        Type: 'One-off',
        'Effective Date': today,
        'Previous Amount': 900,
        'New Amount': 850,
        Reason: 'Christmas discount',
      });
      await openRoom();
      expect(t.text()).toContain('From 9 Jan 2027 · $950.00');
    },
  ],
  [
    '07 restore December, cancel January and retain all four decisions',
    async () => {
      await openRoom();
      await t.tap('Adjust one bill');
      await t.tap('9 Dec 2026');
      await t.tap('Restore scheduled amount');
      await t.say('End discount');
      await t.tap('Confirm adjustment', ['POST ' + CHANGES, 'PATCH ' + CHARGES]);
      expectBill(900);
      await openRoom();
      expect(t.text()).toContain('From 9 Jan 2027 · $950.00');
      await t.tap('Rent changes');
      await t.tap('Ongoing');
      await t.tap('Cancel scheduled change');
      expect(t.text()).toContain('$950.00 → $900.00');
      await t.tap('Confirm change', ['POST ' + CHANGES]);
      expectBill(900);
      const history = t.added(CHANGES).map(r => r.fields);
      expect(history.map(f => f.Type)).toEqual(['Ongoing', 'One-off', 'Restore', 'Cancel']);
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
          .map(r => r.id),
      );
      await openRoom();
      expect(t.text()).not.toContain('From 9 Jan');
      await t.tap('Rent changes');
      for (const type of ['Ongoing', 'One-off', 'Restore', 'Cancel']) expect(t.text()).toContain(type);
    },
  ],
  [
    '08 record $300, show $600 in reminders and protect the partially paid bill',
    async () => {
      await pay(300, false);
      expectBill(900, 600);
      await t.say('/reminder');
      expect(t.text()).toContain(label + ' - subtotal $600.00');
      await openRoom();
      await t.tap('Adjust one bill');
      expect(t.text()).toContain('No eligible unpaid rent bills');
      expect(t.buttons()).not.toContain('9 Dec 2026');
      await t.tap('Cancel');
    },
  ],
  [
    '09 move out today, free the room and preserve debt and history',
    async () => {
      await t.say('/moveout');
      await t.tap(label);
      await t.tap('Today');
      expect(t.text()).toContain('$600.00');
      await t.tap('Confirm', ['PATCH ' + TENANCIES, 'PATCH ' + ROOMS]);
      expect(t.text()).toContain('Move-out saved');
      expect(t.added(CHANGES)).toHaveLength(4);
      expect(t.added(PAYMENTS).map(r => r.fields.Amount)).toEqual([300]);
      expect(t.row(TENANCIES).fields['End Date']).toBe(today);
      expect(t.row(ROOMS).fields.Status).toBe('Vacant');
      expectBill(900, 600);
      await openRoom();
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
    async () => {
      await pay(600, true);
      expectBill(900, 0);
      expect(t.row(CHARGES).fields.Status).toBe('Paid');
      expect(t.added(PAYMENTS).map(r => r.fields.Amount)).toEqual([300, 600]);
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
    async () => {
      const history = structuredClone(t.financialRecords());
      await openRoom();
      await t.tap('Room settings');
      await t.tap('Edit default rent');
      await t.say('1000');
      await t.tap('Confirm', ['PATCH ' + ROOMS]);
      expect(t.row(ROOMS).fields['Default Rent']).toBe(1000);
      await openRoom();
      await t.tap('Room settings');
      await t.tap('Edit code');
      await t.say('DEMO-A');
      await t.tap('Confirm', ['PATCH ' + ROOMS]);
      expect(t.row(ROOMS).fields.Code).toBe('DEMO-A');
      await openRoom('DEMO-A');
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
async function through(count: number) {
  for (const [title, run] of steps.slice(0, count)) {
    try {
      await run();
      t.assertOriginalRecordsUnchanged();
    } catch (error) {
      throw new Error('Walkthrough failed at ' + title, { cause: error });
    }
  }
}

describe('Telegram portfolio walkthrough', () => {
  steps.forEach(([title], i) => it(title, () => through(i + 1), 30000));

  it.each([
    { step: 6, amount: 950, outcome: 'honours the future rate despite the December discount' },
    { step: 7, amount: 900, outcome: 'uses the baseline after cancellation' },
    { step: 9, amount: null, outcome: 'skips the departed tenant despite outstanding debt' },
  ])(
    'January generation after step $step $outcome',
    async ({ step, amount }) => {
      await through(step);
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
        expect(t.notifications()).toBe(run);
        if (run === 2) expect(t.writeCount()).toBe(before);
        expect(t.row(CHARGES)).toEqual(december);
        const future = t
          .added(CHARGES)
          .filter(
            r =>
              r.id !== december.id &&
              Array.isArray(r.fields.Tenancy) &&
              r.fields.Tenancy.includes(t.createdId(TENANCIES)),
          );
        expect(future.map(r => r.fields)).toMatchObject(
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
    },
    30000,
  );
});
