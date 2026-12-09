import { describe, expect, it } from 'vitest';
import { occupancy, vacantDays } from '../src';

describe('physical occupancy on Melbourne dates', () => {
  it('distinguishes a reservation, current stay and departure, including same-day turnover', () => {
    const today = '2027-01-15';
    expect(occupancy('2027-01-25', undefined, today)).toBe('upcoming');
    expect(occupancy('2026-12-15', '2027-01-16', today)).toBe('occupied');
    expect(occupancy('2026-12-15', today, today)).toBe('former');
    expect(occupancy(today, undefined, today)).toBe('occupied');
  });

  it('counts only complete days and rejects overlaps and invalid ranges', () => {
    expect(vacantDays('2027-01-15', '2027-01-25')).toBe(9);
    expect(vacantDays('2027-01-15', '2027-01-15')).toBe(0);
    expect(vacantDays('2028-02-28', '2028-03-01')).toBe(1);
    expect(() => vacantDays('2027-02-02', '2027-02-01')).toThrow();
    expect(() => vacantDays('2027-02-29', '2027-03-01')).toThrow();
    expect(() => occupancy('2027-03-02', '2027-03-01', '2027-01-01')).toThrow();
  });
});
