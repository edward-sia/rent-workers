import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHARGES, PAYMENTS, ROOMS, TENANCIES, TENANTS } from './helpers';
import { PROPERTIES, useWalkthroughClock, walkthrough } from './portfolio-lifecycle-fixture';

const today = '2026-12-09';

beforeEach(useWalkthroughClock);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function cases(d1: boolean) {
  function account() {
    const t = walkthrough(d1 ? 'd1' : undefined);
    const bills = t.records(CHARGES);
    bills.splice(0, bills.length, {
      id: 'recRent',
      fields: {
        Label: 'December rent',
        Amount: 900,
        Tenancy: ['recLease1'],
        'Due Date': today,
        Type: 'Rent',
        Period: '2026-12',
      },
    });
    t.records(PAYMENTS).length = 0;
    t.refresh();
    return t;
  }

  type Account = ReturnType<typeof account>;

  async function review(t: Account, amount: string, bill = 'December rent') {
    await t.say('/pay');
    await t.tap('EX-R1 Resident 1');
    await t.tap(bill);
    await t.say(amount);
    await t.tap('Cash');
    await t.tap('Today');
    expect(t.text()).toContain('Confirm Payment');
  }

  async function verifyBalance(t: Account, amount: number) {
    const money = '$' + amount.toFixed(2);
    expect(t.records(CHARGES)[0]!.fields.Balance).toBe(amount);
    expect(t.records(TENANCIES)[0]!.fields.Balance).toBe(amount);
    await t.say('/reminder');
    expect(t.text()).toBe(
      amount === 0
        ? 'No overdue payments or payments due in the next 14 days.'
        : [
            'Due in next 14 days - subtotal ' + money,
            '',
            'EX-R1 Resident 1 - subtotal ' + money,
            '• ' + today + ' Rent · ' + money,
          ].join('\n'),
    );
    await t.say('/pay');
    expect(t.buttons()).toContain('EX-R1 Resident 1' + (amount ? ' 🔴 ' + money : ' ✅'));
  }

  it('F01 F02 F10 tracks three separate receipts, including the final settlement', async () => {
    const t = account();
    await verifyBalance(t, 900);
    for (const balance of [600, 300, 0]) {
      await review(t, '300');
      await t.tap('Confirm', ['POST ' + PAYMENTS]);
      expect(t.text()).toContain('Payment recorded');
      await verifyBalance(t, balance);
    }
    const receipts = t.records(PAYMENTS);
    expect(receipts).toHaveLength(3);
    expect(new Set(receipts.map((p) => p.id)).size).toBe(3);
    for (const receipt of receipts)
      expect(receipt.fields).toMatchObject({ Charge: ['recRent'], Amount: 300 });
    expect(t.writeCount()).toBe(3);
  });

  it('F03 C02 repeats the identical Confirm webhook without recording another cent', async () => {
    const t = account();
    await review(t, '299.99');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    await t.replay();
    expect(t.records(PAYMENTS)).toMatchObject([{ fields: { Amount: 299.99, Charge: ['recRent'] } }]);
    await verifyBalance(t, 600.01);
  });

  it('F04 F05 F08 D01 keeps the bond, adjusted rent and same-name neighbours separate', async () => {
    const t = account();
    t.records(TENANTS)[1]!.fields.Name = 'Resident 1';
    t.records(TENANCIES)[1]!.fields.Label = 'EX-R2 Resident 1';
    const rent = t.records(CHARGES)[0]!;
    rent.fields.Amount = 850;
    t.records(CHARGES).push(
      {
        id: 'recBond',
        fields: { Label: 'Bond', Tenancy: ['recLease1'], Amount: 350, Type: 'Bond', 'Due Date': today },
      },
      { id: 'recOther', fields: { ...rent.fields, Label: 'Other rent', Tenancy: ['recLease2'] } },
    );
    t.refresh();
    await review(t, '350', 'Bond');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(CHARGES).map((b) => b.fields.Balance)).toEqual([850, 0, 850]);
    await review(t, '50.25');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS).map((p) => p.fields.Charge)).toEqual([['recBond'], ['recRent']]);
    expect(t.records(TENANCIES).map((l) => l.fields.Balance)).toEqual([799.75, 850, 0, 0]);
    expect(rent.fields.Amount).toBe(850);
    expect(t.records(CHARGES)[1]!.fields.Period).toBeUndefined();
    await t.say('/reminder');
    expect(t.text()).toBe(
      [
        'Due in next 14 days - subtotal $1,649.75',
        'EX-R1 Resident 1 - subtotal $799.75\n• 2026-12-09 Rent · $799.75',
        'EX-R2 Resident 1 - subtotal $850.00\n• 2026-12-09 Rent · $850.00',
      ].join('\n\n'),
    );
    await t.say('/pay');
    expect(t.buttons()).toContain('EX-R1 Resident 1 🔴 $799.75');
    await t.tap('EX-R2 Resident 1');
    expect(t.buttons()).not.toContain('December rent');
    await t.tap('Other rent');
    await t.tap('Use $850.00');
    await t.tap('Cash');
    await t.tap('Today');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)[2]!.fields.Charge).toEqual(['recOther']);
    expect(t.records(TENANCIES).map((l) => l.fields.Balance)).toEqual([799.75, 0, 0, 0]);
  });

  it('D02 D05 escapes a Unicode label and defaults a missing charge type without rewriting either', async () => {
    const t = account();
    const label = 'Café_東 *[A]';
    t.records(TENANCIES)[0]!.fields.Label = label;
    delete t.records(CHARGES)[0]!.fields.Type;
    await t.say('/reminder');
    expect(t.text()).toContain('Café\\_東 \\*\\[A\\] - subtotal $900.00');
    expect(t.text()).toContain('• 2026-12-09 Rent · $900.00');
    await t.say('/pay');
    await t.tap(label);
    await t.tap('December rent');
    await t.say('$1,000.00');
    await t.tap('Cash');
    await t.tap('Today');
    expect(t.text()).toContain('$1,000.00');
    await t.tap('Cancel');
    expect(t.writeCount()).toBe(0);
  });

  it.each(['0', '-2', 'abc'])('F07 rejects invalid input %s before a receipt exists', async (input) => {
    const t = account();
    await t.say('/pay');
    await t.tap('EX-R1 Resident 1');
    await t.tap('December rent');
    await t.say(input);
    expect(t.text()).toContain('Invalid amount');
    expect(t.writeCount()).toBe(0);
  });

  it('F06 preserves the full $901 receipt against a $900 bill', async () => {
    const t = account();
    await review(t, '901');
    expect(t.text()).toContain('$901.00');
    expect(t.text()).toContain('Outstanding after:* $0.00');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)).toMatchObject([{ fields: { Charge: ['recRent'], Amount: 901 } }]);
    expect(t.text()).toContain('Charge outstanding after: *$0.00*');
    // Arithmetic of the fictional ledger only. The real overpayment rollup needs separate verification.
    expect(t.records(CHARGES)[0]!.fields).toMatchObject({ 'Amount Paid': 901, Balance: -1 });
    expect(t.records(TENANCIES)[0]!.fields.Balance).toBe(-1);
  });

  it('F07 never writes a different amount from the cents shown for confirmation', async () => {
    const t = account();
    await t.say('/pay');
    await t.tap('EX-R1 Resident 1');
    await t.tap('December rent');
    await t.say('1.005');
    expect(t.text()).toContain('Invalid amount');
    expect(t.text()).toContain('two decimal places');
    expect(t.writeCount()).toBe(0);
    await t.say('1.01');
    await t.tap('Cash');
    await t.tap('Today');
    expect(t.text()).toContain('Amount:*   $1.01');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)).toMatchObject([{ fields: { Amount: 1.01 } }]);
  });

  it('C06 a lost payment response does not cause a second POST on redelivery', async () => {
    const t = account();
    await review(t, '100');
    t.loseResponseAfterCommit(PAYMENTS);
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    await t.replay();
    expect(t.records(PAYMENTS)).toMatchObject([{ fields: { Charge: ['recRent'], Amount: 100 } }]);
    await verifyBalance(t, 800);
  });

  it('B06 F09 keeps debt on a previous lease when the same room is occupied again', async () => {
    const t = account();
    t.records(CHARGES).push({
      id: 'recPrevious',
      fields: {
        Label: 'Final rent',
        Tenancy: ['recLease4'],
        Type: 'Rent',
        'Due Date': '2026-03-01',
        Period: '2026-03',
        Amount: 900,
      },
    });
    t.refresh();
    await t.say('/pay');
    await t.tap('EX-R1 Resident 4');
    expect(t.buttons()).not.toContain('December rent');
    await t.tap('Final rent');
    await t.tap('Use $900.00');
    await t.tap('Cash');
    await t.tap('Today');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)).toMatchObject([{ fields: { Charge: ['recPrevious'], Amount: 900 } }]);
    expect(t.records(TENANCIES)[3]!.fields.Balance).toBe(0);
    await verifyBalance(t, 900);
    expect(t.buttons()).not.toContain('Resident 4');
  });

  it('C04 rejects a reviewed payment after a separate receipt reduces the debt by one cent', async () => {
    const t = account();
    await review(t, '900');
    await t.externalReceipt('recExternal', 'recRent', 0.01);
    await t.tap('Confirm');
    expect(t.text()).toContain('bill changed');
    expect(t.writeCount()).toBe(0);
    await verifyBalance(t, 899.99);
  });

  it('D05 preserves Unicode and punctuation in a receipt and escapes only the Telegram copy', async () => {
    const t = account();
    const name = 'Café_東 *[A]';
    t.records(TENANTS)[0]!.fields.Name = name;
    await review(t, '$300.50');
    expect(t.text()).toContain('Linked renter · Café\\_東 \\*\\[A\\]');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)[0]!.fields.Label).toBe(name + ' 2026-12-09 $300.50');
    await verifyBalance(t, 599.5);
  });

  it.each(['By unit', 'Entire property'])(
    'saves a complete %s rental and reopens the linked space',
    async (mode) => {
      const t = walkthrough(d1 ? 'd1' : undefined);
      await t.say('/portfolio');
      await t.tap('Add property');
      await t.say('Oak');
      await t.tap(mode);
      if (mode === 'By unit') {
        await t.tap('Save property', ['POST ' + PROPERTIES]);
        await t.tap('Add unit');
      }
      await t.say('OAK1');
      await t.say('950');
      if (mode === 'By unit') await t.tap('Save unit', ['POST ' + ROOMS]);
      else await t.tap('Save property', ['POST ' + PROPERTIES, 'POST ' + ROOMS]);
      expect(t.row(PROPERTIES).fields).toMatchObject({ Name: 'Oak', 'Rental Mode': mode });
      expect(t.added(ROOMS)).toMatchObject([
        {
          fields: {
            Code: 'OAK1',
            'Default Rent': 950,
            Status: 'Vacant',
            Property: [t.createdId(PROPERTIES)],
          },
        },
      ]);
      await t.say('/portfolio');
      await t.tap('Oak');
      if (mode === 'By unit') await t.tap('OAK1');
      expect(t.text()).toContain('Vacant');
      t.assertOriginalRecordsUnchanged();
    },
  );

  it('C06 warns about an uncertain payment or confirms the receipt after a lost response', async () => {
    const t = account();
    await review(t, '100');
    t.loseResponseAfterCommit(PAYMENTS);
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)).toMatchObject([{ fields: { Charge: ['recRent'], Amount: 100 } }]);
    // Telling an operator the write failed is unsafe when a retry could create a second receipt.
    if (d1) {
      expect(t.text()).toContain('Payment recorded');
      expect(t.text()).toContain('Receipt ' + t.records(PAYMENTS)[0]!.id);
      await t.replay();
      expect(t.text()).toContain('Check the receipts');
      expect(t.writeCount()).toBe(1);
      return;
    }
    expect(t.text()).toContain('Payment status uncertain');
    expect(t.text()).toContain('HTTP 504');
    expect(t.text()).toContain('December rent · $100.00 · Cash · 2026-12-09');
    expect(t.text()).toContain('Check the receipts');
    expect(t.text()).toContain('Only retry with /pay');
    expect(t.buttons()).toBe('');
    await t.replay();
    expect(t.text()).toContain('Check the receipts');
    expect(t.writeCount()).toBe(1);
  });

  it('P06 repeats the same reminder, picker and selection without changing a single record', async () => {
    const t = account();
    async function screens() {
      await t.say('/reminder');
      const reminder = t.text();
      await t.say('/pay');
      const tenants = t.buttons();
      await t.tap('EX-R1 Resident 1');
      const charges = t.buttons();
      await t.tap('December rent');
      expect(t.buttons()).toContain('Use $900.00');
      return [reminder, tenants, charges, t.text(), t.buttons()];
    }
    const first = await screens();
    expect(await screens()).toEqual(first);
    expect(t.writeCount()).toBe(0);
  });

  it('submits the exact reviewed cents even when multiplying the dollar value by 100 rounds up', async () => {
    const t = account();
    await review(t, '35184372088832.02');
    expect(t.text()).toContain('$35,184,372,088,832.02');
    await t.tap('Confirm', ['POST ' + PAYMENTS]);
    expect(t.records(PAYMENTS)[0]!.fields.Amount).toBe(35184372088832.02);
  });
}

cases(false);
describe('Local D1', () => cases(true));
