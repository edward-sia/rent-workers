import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { mainScript, privateDirectory } from './export-rental-data';

const targets = { reminder: 200, tenants: 200, charge: 150, portfolio: 300, payment: 250, generation: null };
const paths = ['reminder', 'tenants', 'charge', 'portfolio', 'payment', 'generation'] as const;
type Path = (typeof paths)[number];
const backend = z.enum(['airtable', 'd1']);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const duration = z.number().finite().nonnegative();
const count = duration.int().safe();
const sample = z
  .object({
    path: z.enum(paths),
    backend,
    round: count,
    fixture: z.string(),
    observed: backend,
    success: z.boolean(),
    status: count.max(599),
    response: digest,
    records: digest,
    selectorMs: duration,
    storeMs: duration,
    deliveryMs: duration,
    totalMs: duration,
    queries: count,
    rowsRead: count,
    rowsWritten: count,
  })
  .strict();
const timeout = sample.extend({
  success: z.literal(false),
  response: digest.nullable(),
  records: digest.nullable(),
  selectorMs: duration.nullable(),
  storeMs: duration.nullable(),
  deliveryMs: duration.nullable(),
  totalMs: duration.nullable(),
});
const evidence = z
  .object({
    environment: z.enum(['local', 'staging']),
    revision: z.string().regex(/^[a-f0-9]{40}$/),
    snapshot: digest,
    databaseBytes: count.positive(),
    samples: z.array(z.union([sample, timeout])),
  })
  .strict();

type Measurement = z.infer<typeof sample>;
type Observation = Measurement | z.infer<typeof timeout>;
type Slot = Pick<Measurement, 'path' | 'backend' | 'round' | 'fixture'>;
export type Sample = Slot & { [K in Exclude<keyof Measurement, keyof Slot>]: Measurement[K] | null };
export type Evidence = Pick<z.infer<typeof evidence>, 'environment'> & {
  revision: string | null;
  snapshot: string | null;
  databaseBytes: number | null;
  samples: Sample[];
};
const mutating = (path: Path) => path === 'generation' || path === 'payment';

export function template(environment: Evidence['environment']): Evidence {
  const samples: Sample[] = [];
  for (const path of paths) {
    const rounds = mutating(path) ? 5 : 30;
    for (let round = 1; round <= rounds; round++) {
      const order = backend.options.slice();
      if (round % 2 === 0) order.reverse();
      for (const store of order)
        samples.push({
          path,
          round,
          backend: store,
          fixture: mutating(path) ? path + '-' + round : 'baseline',
          observed: null,
          status: null,
          success: null,
          response: null,
          records: null,
          selectorMs: null,
          storeMs: null,
          deliveryMs: null,
          totalMs: null,
          queries: null,
          rowsRead: null,
          rowsWritten: null,
        });
    }
  }
  return { environment, revision: null, snapshot: null, databaseBytes: null, samples };
}

export function elapsed(spans: [number, number][]) {
  let end = 0,
    total = 0;
  for (const [start, stop] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (!Number.isFinite(start) || !Number.isFinite(stop) || start < 0 || stop < start)
      throw Error('Invalid interval');
    total += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return total;
}

function distribution(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  return {
    median: n ? (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2 : null,
    p95: n ? sorted[Math.ceil(n * 0.95) - 1]! : null,
  };
}
const databaseMs = (s: Measurement) => s.selectorMs + s.storeMs;
const passed = (s: Observation): s is Measurement => s.success && s.status === 200;

function summarize(rows: Observation[]) {
  const ok = rows.filter(passed);
  const first = ok.find((s) => s.round === 1);
  return {
    count: rows.length,
    failed: rows.length - ok.length,
    rowsRead: rows.reduce((sum, s) => sum + s.rowsRead, 0),
    rowsWritten: rows.reduce((sum, s) => sum + s.rowsWritten, 0),
    firstMs: first ? databaseMs(first) : null,
    repeatMedianMs: distribution(ok.filter((s) => s.round > 1).map(databaseMs)).median,
    database: distribution(ok.map(databaseMs)),
    selector: distribution(ok.map((s) => s.selectorMs)),
    delivery: distribution(ok.map((s) => s.deliveryMs)),
    total: distribution(ok.map((s) => s.totalMs)),
  };
}

function comparePath(rows: Observation[], path: Path) {
  const airtable = summarize(rows.filter((s) => s.backend === 'airtable'));
  const d1 = summarize(rows.filter((s) => s.backend === 'd1'));
  const limit = targets[path] ?? airtable.database.median;
  return {
    airtable,
    d1,
    limit,
    belowTarget: limit !== null && d1.database.median !== null && d1.database.median < limit,
    p95Regressed:
      d1.database.p95 !== null && airtable.database.p95 !== null && d1.database.p95 > airtable.database.p95,
  };
}

export function compare(input: unknown) {
  const parsed = evidence.safeParse(input);
  const issues = new Set<string>();
  if (!parsed.success) issues.add('invalid or incomplete evidence');
  const samples = parsed.success ? parsed.data.samples : [];
  const expected = template('staging').samples;
  if (samples.length !== expected.length) issues.add('sample count');
  const first = new Map<Path, Observation>();
  samples.forEach((s, i) => {
    const slot = expected[i];
    if (
      !slot ||
      slot.path !== s.path ||
      slot.round !== s.round ||
      slot.backend !== s.backend ||
      slot.fixture !== s.fixture
    )
      issues.add('unmatched sample');
    if (s.observed !== s.backend) issues.add('wrong database');
    if (passed(s) && (databaseMs(s) <= 0 || s.totalMs < Math.max(databaseMs(s), s.deliveryMs)))
      issues.add('invalid timing');
    if (
      s.backend === 'd1' &&
      passed(s) &&
      (s.queries === 0 || s.rowsRead === 0 || mutating(s.path) !== s.rowsWritten > 0)
    )
      issues.add('unexpected database activity');
    if (s.backend === 'airtable' && (s.queries || s.rowsRead || s.rowsWritten))
      issues.add('unexpected D1 activity');
    const previous = first.get(s.path);
    if (!previous) first.set(s.path, s);
    else if (s.response !== previous.response || s.records !== previous.records)
      issues.add('repeat mismatch');
    if (i % 2 === 1) {
      const pair = samples[i - 1]!;
      if (s.response !== pair.response) issues.add('delivery mismatch');
      if (s.records !== pair.records) issues.add('record mismatch');
    }
  });
  const failedCount = samples.filter((s) => !passed(s)).length;
  if (failedCount) issues.add('failed operation');
  const byPath = Object.fromEntries(
    paths.map((path) => [
      path,
      comparePath(
        samples.filter((s) => s.path === path),
        path,
      ),
    ]),
  ) as Record<Path, ReturnType<typeof comparePath>>;
  const a = samples.filter((s) => s.backend === 'airtable'),
    b = samples.filter((s) => s.backend === 'd1');
  const baseline = distribution(a.filter(passed).map(databaseMs)).median;
  const candidate = distribution(b.filter(passed).map(databaseMs)).median;
  const reductionPercent =
    issues.size === 0 && baseline && candidate !== null ? (100 * (baseline - candidate)) / baseline : null;
  const sum = (k: 'rowsRead' | 'rowsWritten' | 'queries') => b.reduce((n, s) => n + s[k], 0);
  const usage = {
    queries: sum('queries'),
    peakQueries: b.reduce((max, s) => Math.max(max, s.queries), 0),
    rowsRead: sum('rowsRead'),
    rowsWritten: sum('rowsWritten'),
    readPercent: sum('rowsRead') / 50000,
    writePercent: sum('rowsWritten') / 1000,
    databaseBytes: parsed.success ? parsed.data.databaseBytes : null,
  };
  const withinFreeLimits =
    !issues.size &&
    usage.peakQueries <= 50 &&
    usage.readPercent <= 100 &&
    usage.writePercent <= 100 &&
    usage.databaseBytes !== null &&
    usage.databaseBytes <= 500_000_000;
  const environment = parsed.success ? parsed.data.environment : null;
  return {
    environment,
    overall: {
      airtable: distribution(a.filter(passed).map(databaseMs)),
      d1: distribution(b.filter(passed).map(databaseMs)),
    },
    valid: issues.size === 0,
    issues: [...issues],
    failed: failedCount,
    paths: byPath,
    usage,
    withinFreeLimits,
    reductionPercent,
    targetsMet:
      environment === 'staging' &&
      withinFreeLimits &&
      reductionPercent !== null &&
      reductionPercent >= 70 &&
      paths.every((path) => byPath[path].belowTarget),
  };
}

function main() {
  const [mode, file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw Error('usage');
  privateDirectory(dirname(file));
  if (mode === '--template') {
    writeFileSync(file, JSON.stringify(template('staging'), null, 2), { mode: 0o600, flag: 'wx' });
    return;
  }
  const stat = lstatSync(file);
  if (mode !== '--compare' || !stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error('private file required');
  const report = compare(JSON.parse(readFileSync(file, 'utf8')));
  console.log(JSON.stringify(report, null, 2));
  if (!report.valid || (report.environment === 'staging' && !report.targetsMet)) process.exitCode = 1;
}
if (mainScript(import.meta.url)) {
  try {
    main();
  } catch {
    console.error('Use --template or --compare with a private evidence file outside the repository.');
    process.exitCode = 1;
  }
}
