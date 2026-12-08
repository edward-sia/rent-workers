import { calendarTime } from './dates';

/** Physical departure frees the room that day. Billing still includes the end date. */
export function occupancy(start: string, end: string | undefined, today: string) {
  calendarTime(start);
  calendarTime(today);
  if (end !== undefined && calendarTime(end) < calendarTime(start)) throw new Error('Invalid tenancy dates');
  if (today < start) return 'upcoming';
  return end && today >= end ? 'former' : 'occupied';
}

/** Same-day handover needs the caller's explicit warning. There are no full vacant days. */
export function vacantDays(out: string, next: string): number {
  const gap = (calendarTime(next) - calendarTime(out)) / 86_400_000;
  if (gap < 0) throw new Error('Tenancies overlap');
  return Math.max(0, gap - 1);
}
