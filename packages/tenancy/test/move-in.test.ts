import { describe, expect, it } from 'vitest';
import { addDaysISO } from '../src/dates';
import {
  MAX_MOVE_IN_RENT_CHARGES,
  checkStartDate,
  dueDayFor,
  generatedThrough,
  partMonthAmount,
  planMoveInCharges,
  tenancyLabel,
} from '../src/move-in';

describe('tenancyLabel', () => {
  it('trims both parts and joins with one space', () => {
    expect(tenancyLabel(' 6B-R6 ', 'Sun Peng ')).toBe('6B-R6 Sun Peng');
  });
});

describe('dueDayFor', () => {
  it('caps the start day at 28 for regular', () => {
    expect(dueDayFor('regular', '2026-11-30')).toBe(28);
  });
  it('uses the start day for regular', () => {
    expect(dueDayFor('regular', '2026-11-20')).toBe(20);
  });
  it('is 1 for part_month', () => {
    expect(dueDayFor('part_month', '2026-11-20')).toBe(1);
  });
});

describe('partMonthAmount', () => {
  it('prorates by days left in the month, rounded to cents', () => {
    expect(partMonthAmount(1500, '2026-11-20')).toBe(542.47);
  });
  it('handles the last day of the month', () => {
    expect(partMonthAmount(1500, '2026-11-30')).toBe(49.32);
  });
  it('handles the 1st (whole month)', () => {
    expect(partMonthAmount(1500, '2026-11-01')).toBe(1479.45);
  });
});

describe('checkStartDate', () => {
  it('accepts exactly 60 days back', () => {
    expect(checkStartDate('2026-09-08', '2026-11-07')).toBeNull();
  });
  it('rejects 61 days back', () => {
    expect(checkStartDate('2026-09-07', '2026-11-07')).toMatch(/60 days/);
  });
  it('accepts a future date', () => {
    expect(checkStartDate('2027-01-05', '2026-11-07')).toBeNull();
  });
});

describe('generatedThrough', () => {
  it('is this month before the 15th', () => {
    expect(generatedThrough('2026-11-14')).toBe('2026-11');
  });
  it('is next month from the 15th', () => {
    expect(generatedThrough('2026-11-15')).toBe('2026-12');
  });
});

describe('planMoveInCharges', () => {
  const base = { startDate: '2026-11-20', monthlyRent: 1500, option: 'regular' as const, firstAmount: 1500 };

  it('creates only the start month before the 15th', () => {
    expect(planMoveInCharges({ ...base, todayUtc: '2026-11-10' })).toEqual([
      { period: '2026-11', dueDate: '2026-11-20', amount: 1500 },
    ]);
  });

  it('adds next month after the 15th', () => {
    expect(planMoveInCharges({ ...base, todayUtc: '2026-11-18' })).toEqual([
      { period: '2026-11', dueDate: '2026-11-20', amount: 1500 },
      { period: '2026-12', dueDate: '2026-12-20', amount: 1500 },
    ]);
  });

  it('uses the 1st and the prorated first amount for part_month', () => {
    expect(
      planMoveInCharges({ ...base, option: 'part_month', firstAmount: 542.47, todayUtc: '2026-11-18' }),
    ).toEqual([
      { period: '2026-11', dueDate: '2026-11-20', amount: 542.47 },
      { period: '2026-12', dueDate: '2026-12-01', amount: 1500 },
    ]);
  });

  it('creates only the first charge for a start date past what the generator covers', () => {
    expect(planMoveInCharges({ ...base, startDate: '2027-01-05', todayUtc: '2026-11-10' })).toEqual([
      { period: '2027-01', dueDate: '2027-01-05', amount: 1500 },
    ]);
  });

  it('rolls the periods over into the next year', () => {
    expect(planMoveInCharges({ ...base, startDate: '2026-12-20', todayUtc: '2027-02-16' })).toEqual([
      { period: '2026-12', dueDate: '2026-12-20', amount: 1500 },
      { period: '2027-01', dueDate: '2027-01-20', amount: 1500 },
      { period: '2027-02', dueDate: '2027-02-20', amount: 1500 },
      { period: '2027-03', dueDate: '2027-03-20', amount: 1500 },
    ]);
  });

  it('keeps a start on the 30th as the first due date and uses the 28th after it', () => {
    expect(planMoveInCharges({ ...base, startDate: '2027-01-30', todayUtc: '2027-02-16' })).toEqual([
      { period: '2027-01', dueDate: '2027-01-30', amount: 1500 },
      { period: '2027-02', dueDate: '2027-02-28', amount: 1500 },
      { period: '2027-03', dueDate: '2027-03-28', amount: 1500 },
    ]);
  });
});

describe('MAX_MOVE_IN_RENT_CHARGES', () => {
  it('is the most rent charges any allowed start date can give', () => {
    let most = 0;
    // Every day of a year as "today", and every start date from 60 days back to 90 days ahead.
    for (let day = 0; day < 366; day += 1) {
      const today = addDaysISO('2026-01-01', day);
      for (let offset = -60; offset <= 90; offset += 1) {
        const startDate = addDaysISO(today, offset);
        if (checkStartDate(startDate, today) !== null) continue;
        for (const option of ['regular', 'part_month'] as const) {
          const plan = planMoveInCharges({ startDate, monthlyRent: 1500, option, firstAmount: 1500, todayUtc: today });
          most = Math.max(most, plan.length);
        }
      }
    }
    expect(most).toBe(MAX_MOVE_IN_RENT_CHARGES);
  });
});

it('B01 B08 includes leap day and prices the sixteen days from 16 January independently', () => {
  expect(partMonthAmount(1200, '2028-02-28')).toBe(78.90);
  expect(partMonthAmount(1200, '2028-02-29')).toBe(39.45);
  expect(partMonthAmount(1200, '2027-01-16')).toBe(631.23);
});
