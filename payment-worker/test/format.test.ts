import { bucketOutstandingCharges } from '../src/outstanding';
import { describe, expect, it } from 'vitest';
import {
  escapeTelegramMarkdown,
  failureSummary,
  formatAUD,
  httpStatusOf,
  parseAmount,
  parsePaymentAmount,
  parseDate,
  melbourneDateISO,
  melbourneYesterdayISO,
} from '../src/format';

describe('formatAUD', () => {
  it('formats with $ and 2 dp', () => {
    expect(formatAUD(1650)).toBe('$1,650.00');
  });

  it('groups thousands', () => {
    expect(formatAUD(1234567.5)).toBe('$1,234,567.50');
  });
});

describe('escapeTelegramMarkdown', () => {
  it('escapes Markdown control characters in dynamic values', () => {
    expect(escapeTelegramMarkdown('A_B [C](D) *E* `F` \\G')).toBe('A\\_B \\[C\\]\\(D\\) \\*E\\* \\`F\\` \\\\G');
  });
});

describe('parseAmount', () => {
  it.each([
    ['1650', 1650],
    ['1650.00', 1650],
    ['$1,650', 1650],
    ['$1,650.50', 1650.5],
  ])('parses %s as %s', (input, expected) => {
    expect(parseAmount(input)).toBe(expected);
  });

  it.each(['abc', '', '-5', '0', 'NaN'])('rejects %s', (input) => {
    expect(parseAmount(input)).toBeNull();
  });
});

describe('parseDate', () => {
  it('accepts YYYY-MM-DD', () => {
    expect(parseDate('2026-04-25')).toBe('2026-04-25');
  });

  it('converts DD/MM/YYYY', () => {
    expect(parseDate('25/04/2026')).toBe('2026-04-25');
  });

  it('rejects garbage', () => {
    expect(parseDate('abc')).toBeNull();
  });

  it('rejects invalid calendar dates', () => {
    expect(parseDate('2026-13-40')).toBeNull();
    expect(parseDate('2026-02-31')).toBeNull();
  });
});

describe('melbourneDateISO / melbourneYesterdayISO', () => {
  it('uses the Melbourne calendar day, not the UTC day', () => {
    const now = new Date('2026-11-07T23:30:00Z');

    expect(melbourneDateISO(now)).toBe('2026-11-08');
    expect(melbourneYesterdayISO(now)).toBe('2026-11-07');
  });

  it('defaults to the current time', () => {
    expect(melbourneDateISO()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('httpStatusOf', () => {
  it('keeps only the HTTP status from an Airtable error', () => {
    const error = new Error('Airtable update [tblX]: HTTP 422: {"error":{"message":"secret"}}');
    expect(httpStatusOf(error)).toBe('HTTP 422');
  });

  it('falls back when the error has no HTTP status', () => {
    expect(httpStatusOf(new Error('network down'))).toBe('request failed');
  });
});

describe('failureSummary', () => {
  it('keeps only the HTTP status', () => {
    const error = new Error('Airtable create [tblX]: HTTP 422: {"error":{"message":"secret"}}');
    expect(failureSummary(error)).toBe('HTTP 422');
  });

  it('names a schema mismatch without the field details', () => {
    const error = new Error('Airtable schema mismatch on create [tblX/rec1] at Label: Required');
    expect(failureSummary(error)).toBe('schema mismatch');
  });

  it('names a timeout', () => {
    const error = new Error('Airtable create [tblX]: The operation was aborted due to timeout');
    expect(failureSummary(error)).toBe('timeout');
  });

  it('falls back for anything else', () => {
    expect(failureSummary(new Error('network down'))).toBe('request failed');
  });
});

it.each([
  ['2026-04-04T12:59:59Z', '2026-04-04', '2026-04-03'],
  ['2026-04-04T13:00:00Z', '2026-04-05', '2026-04-04'],
  ['2026-04-04T16:00:00Z', '2026-04-05', '2026-04-04'],
  ['2026-04-05T13:59:59Z', '2026-04-05', '2026-04-04'],
  ['2026-10-03T13:59:59Z', '2026-10-03', '2026-10-02'],
  ['2026-10-03T14:00:00Z', '2026-10-04', '2026-10-03'],
  ['2026-10-03T16:00:00Z', '2026-10-04', '2026-10-03'],
  ['2026-10-04T13:00:00Z', '2026-10-05', '2026-10-04'],
])('B03 derives Melbourne today and yesterday around daylight saving at %s', (utc, today, yesterday) => {
  expect(melbourneDateISO(new Date(utc))).toBe(today);
  expect(melbourneYesterdayISO(new Date(utc))).toBe(yesterday);
  const buckets = bucketOutstandingCharges({
    today: melbourneDateISO(new Date(utc)), horizonDays: 14, tenancies: [],
    charges: [yesterday, today].map(date => ({
      id: date, fields: { Label: date, 'Due Date': date, Balance: 1 },
    })),
  });
  expect(buckets.payNow.map(row => row.dueDate)).toEqual([yesterday]);
  expect(buckets.dueSoon.map(row => row.dueDate)).toEqual([today]);
});

describe('payment precision', () => {
  it.each([
    ['0.01', 0.01], ['0.29', 0.29], ['001.5', 1.5], ['$1,234.56', 1234.56],
  ] as const)('preserves the cents in %s', (input, expected) => {
    expect(parsePaymentAmount(input)).toBe(expected);
  });

  it.each(['1.005', '1.000', '1.2.3', '1,23', '90071992547409.92', '90071992547409.90'])(
    'refuses ambiguous or unrepresentable input %s', input => {
      expect(parsePaymentAmount(input)).toBeNull();
    },
  );
});
