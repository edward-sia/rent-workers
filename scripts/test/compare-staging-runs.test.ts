import { expect, it } from 'vitest';
import { compare, template, type Evidence, type Sample, elapsed } from '../compare-staging-runs';

function matched(): Evidence {
  const data = template('staging');
  data.revision = 'a'.repeat(40);
  data.snapshot = 'b'.repeat(64);
  data.databaseBytes = 1_000_000;
  for (const sample of data.samples) {
    const d1 = sample.backend === 'd1';
    Object.assign(sample, {
      observed: sample.backend,
      status: 200,
      success: true,
      response: 'a'.repeat(64),
      records: 'b'.repeat(64),
      selectorMs: 5,
      storeMs: d1 ? 15 : 95,
      deliveryMs: 25,
      totalMs: 140,
      queries: d1 ? 3 : 0,
      rowsRead: d1 ? 10 : 0,
      rowsWritten: d1 && ['payment', 'generation'].includes(sample.path) ? 4 : 0,
    });
  }
  return data;
}

it('uses the elapsed critical path for overlapping and out-of-order calls', () => {
  expect(
    elapsed([
      [12, 18],
      [2, 7],
      [5, 9],
      [3, 4],
    ]),
  ).toBe(13);
  expect(() => elapsed([[4, 1]])).toThrow();
});

it('compares a fixed alternating mix and keeps first calls, delivery and query costs visible', () => {
  const data = matched();
  expect(data.samples).toHaveLength(260);
  expect(data.samples.slice(0, 4).map((s) => s.backend)).toEqual(['airtable', 'd1', 'd1', 'airtable']);
  const result = compare(data);
  expect(result).toMatchObject({
    valid: true,
    targetsMet: true,
    reductionPercent: 80,
    failed: 0,
    usage: {
      queries: 390,
      rowsRead: 1300,
      rowsWritten: 40,
      peakQueries: 3,
      readPercent: 0.026,
      writePercent: 0.04,
    },
  });
  expect(result.paths.reminder.d1).toMatchObject({
    count: 30,
    firstMs: 20,
    repeatMedianMs: 20,
    database: { median: 20, p95: 20 },
    selector: { median: 5 },
    delivery: { median: 25 },
    total: { median: 140 },
  });
  expect(result.paths.payment.d1.count).toBe(5);
});

const corruptions: [string, (data: Evidence) => void][] = [
  ['missing observation', (x: Evidence) => x.samples.pop()],
  ['missing backend', (x: Evidence) => (x.samples = x.samples.filter((s) => s.backend === 'd1'))],
  ['duplicate round', (x: Evidence) => (x.samples[2] = { ...x.samples[1]! })],
  ['wrong fixture', (x: Evidence) => (x.samples[1]!.fixture = 'wrong')],
  ['wrong links despite matching totals', (x: Evidence) => (x.samples[1]!.records = 'e'.repeat(64))],
  ['changed Telegram output', (x: Evidence) => (x.samples[1]!.response = 'd'.repeat(64))],
  ['fallback', (x: Evidence) => (x.samples[1]!.observed = 'airtable')],
  ['unmeasured D1 reads', (x: Evidence) => (x.samples[1]!.queries = 0)],
  ['read path writes', (x: Evidence) => (x.samples[1]!.rowsWritten = 1)],
  ['unfilled template', (x: Evidence) => (x.samples[0]!.totalMs = null)],
  ['invalid timing', (x: Evidence) => (x.samples[0]!.totalMs = 1)],
];
it.each(corruptions)('rejects %s', (_, alter) => {
  const data = matched();
  alter(data);
  expect(compare(data).valid).toBe(false);
});

it('keeps failed operations and HTTP 200 application errors visible', () => {
  const data = matched();
  data.samples[1]!.success = false;
  data.samples[3]!.status = 503;
  const report = compare(data);
  expect(report).toMatchObject({ valid: false, targetsMet: false, failed: 2 });
  expect(report.paths.reminder.d1).toMatchObject({ count: 30, failed: 1 });
  expect(report.reductionPercent).toBeNull();
});

it('reports nearest-rank p95 regressions even when median passes', () => {
  const data = matched();
  const samples = data.samples.filter((s) => s.backend === 'd1' && s.path === 'reminder');
  samples.forEach((sample: Sample, i) => {
    sample.storeMs = i < 28 ? 15 : 200;
    sample.totalMs = 300;
  });
  expect(compare(data).paths.reminder).toMatchObject({
    p95Regressed: true,
    d1: { database: { median: 20, p95: 205 } },
  });
});

it('never certifies local timings, overloaded invocations or a missed per-path target', () => {
  const data = matched();
  data.environment = 'local';
  expect(compare(data).targetsMet).toBe(false);
  data.environment = 'staging';
  data.samples[1]!.queries = 51;
  expect(compare(data).targetsMet).toBe(false);
  data.samples[1]!.queries = 2;
  for (const s of data.samples.filter((s) => s.path === 'charge' && s.backend === 'd1')) {
    s.storeMs = 145;
    s.totalMs = 180;
  }
  expect(compare(data).targetsMet).toBe(false);
});

it('rejects private fields without echoing input values', () => {
  const data = matched();
  const report = compare({ ...data, notes: 'private text' });
  expect(report.valid).toBe(false);
  expect(JSON.stringify(report)).not.toContain('private text');
});

it('rejects a repeat that drifts on both stores and a contradictory provider trace', () => {
  const data = matched();
  data.samples[2]!.response = data.samples[3]!.response = 'c'.repeat(64);
  expect(compare(data).valid).toBe(false);
  const mixed = matched();
  mixed.samples[0]!.queries = 4;
  expect(compare(mixed).valid).toBe(false);
});
it('counts a timed-out request even when the response and delivery metrics are absent', () => {
  const data = matched();
  Object.assign(data.samples[0]!, { success: false, status: 0, response: null, deliveryMs: null });
  expect(compare(data)).toMatchObject({
    failed: 1,
    valid: false,
    targetsMet: false,
    paths: { reminder: { airtable: { count: 30, failed: 1 } } },
  });
});
