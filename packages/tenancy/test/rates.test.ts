import { describe, expect, it } from 'vitest';
import {
  effectiveRent, eligibleBill, hasOverride, nextDueDates, previewRentChange, resolveSchedule,
  type RentBill, type RentChange, type RentIntent, type RentSnapshot,
} from '../src';

const feb = '2027-02-01';
const mar = '2027-03-01';
const apr = '2027-04-01';
const today = '2027-01-20';
const bill: RentBill = {
  id: 'b', tenancyId: 't', type: 'Rent', period: '2027-02', due: feb,
  amountCents: 90000, balanceCents: 90000,
};
const snapshot: RentSnapshot = {
  tenancyId: 't', start: '2026-05-01', dueDay: 1, baseCents: 90000, bills: [bill], changes: [],
};
const rise: RentIntent = { type: 'Ongoing', effectiveDate: feb, newCents: 95000 };
const discount: RentIntent = { type: 'One-off', effectiveDate: feb, chargeId: 'b', newCents: 85000, reason: 'Discount' };
const cancel: RentIntent = { type: 'Cancel', effectiveDate: feb };
const restore: RentIntent = { type: 'Restore', effectiveDate: feb, chargeId: 'b', reason: 'Ended' };
function row(order: number, fields: Partial<RentChange> = {}): RentChange {
  return {
    tenancyId: 't', effectiveDate: feb, type: 'Ongoing', previousCents: 90000, newCents: 95000,
    createdTime: `2027-01-10T00:00:0${order}.000Z`, ...fields,
  };
}
function review(intent: RentIntent, fields: Partial<RentSnapshot> = {}, utc = today) {
  return previewRentChange({ ...snapshot, ...fields }, intent, today, utc);
}

describe('dated rents', () => {
  it('replaces in recording order, cancels a boundary and preserves earlier insertions and later changes', () => {
    const changes = [
      row(2, { newCents: 97000 }), row(1), row(3, { effectiveDate: apr, newCents: 98000 }),
    ];
    expect(effectiveRent(90000, resolveSchedule(changes), feb)).toBe(97000);
    const rates = resolveSchedule([...changes, row(4, { ...cancel, newCents: 90000 }),
      row(5, { effectiveDate: '2027-01-01', newCents: 93000 })]);
    expect(effectiveRent(90000, rates, '2026-12-01')).toBe(90000);
    expect(effectiveRent(90000, rates, feb)).toBe(93000);
    expect(effectiveRent(90000, rates, apr)).toBe(98000);
  });

  it('rejects same-target timestamp ties, mixed agreements and malformed amounts', () => {
    expect(() => resolveSchedule([row(1), row(1, { newCents: 96000 })])).toThrow();
    expect(() => hasOverride([row(1, discount), row(1, restore)], 'b')).toThrow();
    expect(() => resolveSchedule([row(1), row(2, { tenancyId: 'other' })])).toThrow();
    expect(() => resolveSchedule([row(1, { newCents: 1.5 })])).toThrow();
    expect(() => resolveSchedule([row(1, { createdTime: '' })])).toThrow();
    expect(resolveSchedule([row(1), row(1, discount)])).toHaveLength(1);
  });

  it('offers actual due dates, skips part-month first rent and respects an inclusive end', () => {
    expect(nextDueDates('2028-02-29', '2028-03-28', 28, '2028-02-10', 3))
      .toEqual(['2028-02-29', '2028-03-28']);
    expect(nextDueDates('2027-01-16', undefined, 1, '2027-01-12', 2)).toEqual([feb, mar]);
    expect(nextDueDates('2027-01-12', undefined, 12, '2027-01-13', 1)).toEqual(['2027-02-12']);
  });
});

describe('review once before any writes', () => {
  const paidRent = { ...bill, id: 'old', period: '2026-08', due: '2026-08-01',
    status: 'Paid', balanceCents: 0, hasPayments: true };
  const oldBond = { ...paidRent, id: 'bond', type: 'Bond' };

  it.each([oldBond, { ...oldBond, period: undefined }, { ...oldBond, balanceCents: 300, status: 'Partial' }])(
    'keeps a historical bond outside rent coverage and preserves its balance %o', bond => {
      const state = { ...snapshot, bills: [paidRent, bond, bill] };
      const before = structuredClone(state);
      expect(eligibleBill(state, bond, today)).toBe(false);
      expect(eligibleBill(state, bill, today)).toBe(true);
      for (const intent of [rise, discount]) {
        expect(review(intent, state)).toMatchObject({ conflicts: [], missing: [], updates: [{ id: bill.id }] });
      }
      expect(state).toEqual(before);
    },
  );

  it.each([
    { period: '2027-01' }, { due: '2027-01-01' }, { period: '2026-13' }, { due: '2026-02-30' },
    { due: undefined }, { tenancyId: 'other' }, { type: 'Rent' }, { type: 'Fee' }, { type: '' },
  ])('still blocks ambiguous bonds, foreign links and duplicate rent %o', fields => {
    const state = { ...snapshot, bills: [paidRent, { ...oldBond, ...fields }, bill] };
    expect(eligibleBill(state, bill, today)).toBe(false);
    expect(review(rise, state).conflicts.length).toBeGreaterThan(0);
  });

  it('rejects a one-off history entry linked to a historical bond', () => {
    const changes = [row(1, { ...discount, effectiveDate: paidRent.due, chargeId: oldBond.id })];
    expect(review(rise, { bills: [paidRent, oldBond, bill], changes }).conflicts.length).toBeGreaterThan(0);
  });

  it('leaves an older cross-month bill and its payments alone during future edits', () => {
    const old = { ...bill, id: 'old', period: '2026-06', due: '2026-05-31', hasPayments: true, balanceCents: 500 };
    const state = { ...snapshot, bills: [old, bill] };
    expect(eligibleBill(state, old, today)).toBe(false);
    expect(eligibleBill(state, bill, today)).toBe(true);
    for (const intent of [rise, discount]) {
      expect(review(intent, state)).toMatchObject({ conflicts: [], missing: [], updates: [{ id: bill.id }] });
    }
  });

  it.each([
    ['2027-02', '2026-12-31'], ['2026-12', feb], ['2027-01', '2026-12-31'],
    ['2026-13', '2026-05-31'], ['2026-06', '2026-02-30'],
  ])('blocks ambiguous or invalid coverage for %s due %s', (period, due) => {
    const result = review(rise, { bills: [{ ...bill, period, due }] });
    expect(result.conflicts.length).toBeGreaterThan(0);
    expect(result.missing).toEqual([]);
  });

  it('walks the rise, override, restore and cancel without changing the baseline', () => {
    expect(review(rise)).toMatchObject({
      previousCents: 90000, newCents: 95000, conflicts: [], missing: [],
      updates: [{ id: 'b', due: feb, previousCents: 90000, newCents: 95000 }],
      next: { due: mar, cents: 95000 },
    });
    const changes = [row(1)];
    const at = (cents: number) => ({ changes, bills: [{ ...bill, amountCents: cents, balanceCents: cents }] });
    expect(review(discount, at(95000))).toMatchObject({
      previousCents: 95000, newCents: 85000, conflicts: [], next: { due: mar, cents: 95000 },
    });
    changes.push(row(2, { ...discount, previousCents: 95000 }));
    expect(hasOverride(changes, 'b')).toBe(true);
    expect(review(cancel, at(85000)).conflicts.length).toBeGreaterThan(0);
    expect(review({ ...discount, newCents: 83000 }, at(85000)).conflicts).toEqual([]);
    expect(review(restore, at(85000))).toMatchObject({ previousCents: 85000, newCents: 95000, conflicts: [] });
    changes.push(row(3, { ...restore, previousCents: 85000, newCents: 95000 }));
    expect(hasOverride(changes, 'b')).toBe(false);
    expect(review(cancel, at(95000))).toMatchObject({ previousCents: 95000, newCents: 90000, conflicts: [] });
    expect(snapshot.baseCents).toBe(90000);
  });

  it('allows explicit cancellation and restore even when their amounts coincide', () => {
    const changes = [row(1, { newCents: 90000 })];
    expect(review(cancel, { changes }).conflicts).toEqual([]);
    changes.push(row(2, { ...discount, newCents: 90000 }));
    expect(review(restore, { changes }).conflicts).toEqual([]);
  });

  it('limits missing creates to the affected horizon at the UTC cutoff', () => {
    const empty = { bills: [] };
    expect(previewRentChange({ ...snapshot, ...empty }, rise, '2027-01-15', '2027-01-14').missing).toEqual([]);
    expect(previewRentChange({ ...snapshot, ...empty }, rise, '2027-01-15', '2027-01-15').missing)
      .toEqual([{ due: feb, cents: 95000 }]);
    expect(review({ ...rise, effectiveDate: mar }, empty).missing).toEqual([]);
    expect(review(rise, { end: feb }).next).toBeUndefined();
  });

  it('stops at an independent boundary and shows the actual following issued amount', () => {
    const later = { ...bill, id: 'm', period: '2027-03', due: mar, amountCents: 82000, balanceCents: 0 };
    const changes = [row(1, { effectiveDate: mar, newCents: 82000 })];
    expect(review(rise, { bills: [bill, later], changes })).toMatchObject({
      conflicts: [], updates: [{ id: 'b' }], boundary: { from: mar, cents: 82000 }, next: { due: mar, cents: 82000 },
    });
    expect(review(discount, { bills: [bill, later], changes }).next).toEqual({ due: mar, cents: 82000 });
  });

  it('includes every affected issued bill even beyond the normal horizon', () => {
    const later = { ...bill, id: 'm', period: '2027-03', due: mar };
    expect(review(rise, { bills: [later, bill] }).updates.map(b => b.id)).toEqual(['b', 'm']);
    expect(review(rise, { bills: [bill, { ...later, hasPayments: true }] }).conflicts.length).toBeGreaterThan(0);
  });

  it.each([
    { balanceCents: 0 }, { balanceCents: 500 }, { hasPayments: true }, { status: 'Paid' },
    { type: 'Bond' }, { type: 'Fee' }, { type: '', period: undefined }, { tenancyId: 'other' }, { period: undefined },
    { due: '2027-02-02' }, { amountCents: 88000, balanceCents: 88000 },
  ])('protects unsafe bills %o', fields => {
    const candidate = { ...bill, ...fields };
    const state = { ...snapshot, bills: [candidate] };
    expect(eligibleBill(state, candidate, today)).toBe(false);
    expect(review(discount, state).conflicts.length).toBeGreaterThan(0);
    expect(review(rise, state).conflicts.length).toBeGreaterThan(0);
  });

  it('protects part-month first rent, prior debt and periodless bonds while reviewing February', () => {
    const partial = { ...bill, id: 'p', period: '2027-01', due: '2027-01-16', amountCents: 63123 };
    const state = { ...snapshot, start: '2027-01-16', bills: [partial, bill, { ...bill, id: 'bond', type: 'Bond', period: undefined }] };
    expect(eligibleBill(state, partial, '2027-01-16')).toBe(false);
    expect(review(rise, state).conflicts).toEqual([]);
    expect(review(rise, { end: '2027-01-31' }).conflicts.length).toBeGreaterThan(0);
    expect(eligibleBill(snapshot, bill, mar)).toBe(false);
  });

  it.each([
    { ...rise, newCents: 90000 }, { ...discount, newCents: 90000 },
    { ...rise, newCents: -1 }, { ...rise, newCents: 1.5 }, { ...rise, newCents: 0 },
    { ...rise, effectiveDate: '2027-02-02' }, { ...rise, effectiveDate: '2027-01-01' },
    { ...discount, reason: '   ' }, { ...restore, reason: '' }, restore, cancel,
  ])('rejects unsupported decisions %o', intent => {
    expect(review(intent).conflicts.length).toBeGreaterThan(0);
  });
});
