import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { Miniflare } from 'miniflare';
import { vi } from 'vitest';
import type { D1Database, D1PreparedStatement, D1Result } from '@cloudflare/workers-types';
import { previewGeneration, type RentalStore } from '@rent/database';
import { admission, selector, type Command, type Staging } from '@rent/database/selection';
import { createAirtableStore } from '@rent/database-airtable';
import { createD1Store, initialReads } from '@rent/database-d1';
import { matches } from '../../packages/database/test/fixture-filter';
import { tableIds } from '../../packages/database/test/records';
import { fetchReminderBuckets, sortPaymentTenancies } from '../../payment-worker/src/outstanding';
import { formatReminderMessages } from '../../payment-worker/src/reminder';
import { template, type Sample, elapsed } from '../compare-staging-runs';
import { capture, stagingBase } from '../export-rental-data';
import { check, digest, names, cents, type Records } from '../rental-snapshot';
import { importSnapshot } from '../import-d1';
import { source, stamp } from './rental-fixtures';

const day = '2026-12-09';
const bill = 'recBill1M12';
const clock = () => performance.now();

function localRuntime() {
  const compile = (path: string) =>
    transpileModule(readFileSync('payment-worker/' + path + '.ts', 'utf8'), {
      compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
    }).outputText;
  return new Miniflare({
    compatibilityDate: '2024-12-30',
    compatibilityFlags: ['nodejs_compat'],
    modules: [
      {
        type: 'ESModule',
        path: 'test/staging-selector',
        contents:
          compile('test/staging-selector') +
          `
      export default {async fetch(request,env){
        const stub=env.SELECTOR.get(env.SELECTOR.idFromName('staging-rent'));
        return Response.json(await stub.command(await request.json()));
      }};`,
      },
      { type: 'ESModule', path: 'src/gate', contents: compile('src/gate') },
    ],
    durableObjects: { SELECTOR: { className: 'StagingSelector', useSQLite: true } },
    d1Databases: ['baseline', ...Array.from({ length: 10 }, (_, i) => 'write' + i)],
    outboundService: async () => {
      throw Error('External calls disabled');
    },
  });
}

function metered(db: D1Database) {
  let queries = 0,
    rowsRead = 0,
    rowsWritten = 0;
  const count = (r: D1Result) => {
    rowsRead += r.meta.rows_read;
    rowsWritten += r.meta.rows_written;
    return r;
  };
  const bound = new Map<D1PreparedStatement, D1PreparedStatement>();
  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const all = async () => {
      queries++;
      return count(await statement.all());
    };
    const proxy = {
      bind: (...args: unknown[]) => wrap(statement.bind(...args)),
      all,
      async first() {
        return (await all()).results[0] ?? null;
      },
    } as D1PreparedStatement;
    bound.set(proxy, statement);
    return proxy;
  }
  const connection = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    async batch(statements: D1PreparedStatement[]) {
      queries++;
      return (await db.batch(statements.map((s) => bound.get(s)!))).map(count);
    },
  } as D1Database;
  return { connection, stats: () => ({ queries, rowsRead, rowsWritten }) };
}

function mockTransport(rows: Records) {
  let requests = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const [, version, base, table] = url.pathname.split('/');
    const name = names.find((n) => tableIds[n] === table);
    check(
      url.origin === 'https://api.airtable.com' && version === 'v0' && base === stagingBase && name,
      'unexpected transport',
    );
    requests++;
    if (req.method === 'GET') {
      const filter = url.searchParams.get('filterByFormula') ?? '';
      return Response.json({ records: rows[name].filter((r) => matches(r.fields, filter, r.id)) });
    }
    check(req.method === 'POST' && (name === 'Payments' || name === 'Charges'), 'unexpected write');
    const { fields } = (await req.json()) as { fields: Record<string, unknown> };
    const row = { id: 'recTrial' + requests, fields, createdTime: stamp.toISOString() };
    rows[name].push(row);
    return Response.json(row);
  });
  return () => requests;
}

async function execute(path: Sample['path'], store: RentalStore) {
  if (path === 'reminder') return formatReminderMessages(await fetchReminderBuckets(store, day));
  if (path === 'tenants') {
    const [tenants, charges] = await Promise.all([
      store.listPaymentTenancies(day),
      store.listOutstanding({ purpose: 'pay', today: day }),
    ]);
    return sortPaymentTenancies(tenants, charges, day).map(({ id, fields }) => [
      id,
      fields.Label,
      fields.Balance,
    ]);
  }
  if (path === 'charge') {
    const charge = await store.getCharge(bill);
    check(charge, 'bill absent');
    return [charge.Label, charge.Balance, charge.Tenancy];
  }
  if (path === 'portfolio') {
    const view = store.readPortfolio(day);
    const rooms = await view.rooms();
    const properties = await view.properties();
    return [properties, rooms].map((rows) => rows.map((r) => [r.id, r.fields]));
  }
  if (path === 'payment') {
    const result = await store.recordPayment({
      operationId: 'sample',
      expected: 'review',
      current: 'review',
      chargeId: bill,
      amountCents: 30000,
      expectedBalanceCents: 70000,
      paidDate: day,
      method: 'Cash',
      label: 'Demo',
      notes: 'Synthetic',
    });
    check(result.status === 'committed' && result.ids.length === 1, 'payment failed');
    return result.amounts.map((a) => a.cents);
  }
  const plan = await previewGeneration(store, new Date('2026-12-15T00:00:00Z'));
  const results = store.generateRents ? await store.generateRents(plan.bills) : [];
  if (!store.generateRents) for (const bill of plan.bills) results.push(await store.generateRent(bill));
  check(results.length === 3 && results.every((r) => r.status === 'committed'), 'generation failed');
  return plan.bills.map((b) => [b.tenancyId, b.period, b.dueDate, b.amountCents]);
}

async function effects(rows: Records, db?: D1Database) {
  if (db) {
    const receipts = await db
      .prepare('SELECT charge_id,amount_cents,paid_date,method,label,notes FROM payments ORDER BY rowid')
      .all();
    const bills = await db
      .prepare('SELECT tenancy_id,amount_cents,period,due_date,kind,label FROM charges ORDER BY rowid')
      .all();
    return [receipts.results, bills.results];
  }
  return [
    rows.Payments.map(({ fields: f }) => ({
      charge_id: (f.Charge as string[])[0],
      amount_cents: cents(f.Amount),
      paid_date: f['Paid Date'],
      method: f.Method ?? null,
      label: f.Label,
      notes: f.Notes ?? null,
    })),
    rows.Charges.map(({ fields: f }) => ({
      tenancy_id: (f.Tenancy as string[])[0],
      amount_cents: cents(f.Amount),
      period: f.Period,
      due_date: f['Due Date'],
      kind: f.Type,
      label: f.Label,
    })),
  ];
}

export async function measureLocal() {
  const evidence = template('local');
  const bundle = await capture(stagingBase, source().read, stamp);
  evidence.snapshot = bundle.checksum;
  const release = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  evidence.revision = release;
  const runtime = localRuntime();
  let active = 'airtable',
    generation = 1,
    index = 0,
    write = 0;
  let spans: [number, number][] = [];
  const command = async (input: Command) => {
    const start = clock();
    const response = await runtime.dispatchFetch('https://local.invalid/', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    const result = await response.json();
    spans.push([start, clock()]);
    return result;
  };
  try {
    const config = {
      AIRTABLE_BASE_ID: stagingBase,
      RENT_CONTROL_TOKEN: 'x'.repeat(40),
      RENT_RELEASE: release,
      RENT_D1_ID: '12345678-1234-4123-8123-123456789abc',
      RENT_MANIFEST: bundle.checksum,
      APP_VERSION: { id: 'local' },
      RENT_SELECTOR: { idFromName: () => 1, get: () => ({ command }) } as unknown as Staging['RENT_SELECTOR'],
    };
    const fresh = async (name: string) => {
      const db = (await runtime.getD1Database(name)) as unknown as D1Database;
      await importSnapshot(db, bundle, { now: stamp });
      return db;
    };
    const baseline = await fresh('baseline');
    const control = selector({ ...config, RENT_DB: baseline });
    await control.command({ action: 'init', generation: 0, release });
    await control.command({ action: 'resume', generation, release });
    for (const sample of evidence.samples) {
      if (sample.backend !== active) {
        await control.command({ action: 'pause', generation, release });
        generation = (
          await control.command({ action: 'select', backend: sample.backend, generation, release })
        ).generation;
        await control.command({ action: 'resume', generation, release });
        active = sample.backend;
      }
      const isD1 = sample.backend === 'd1';
      const db = isD1 && sample.fixture !== 'baseline' ? await fresh('write' + write++) : baseline;
      const { connection, stats } = metered(db);
      const rows = structuredClone(bundle.records);
      const requests = mockTransport(rows);
      spans = [];
      const start = clock();
      const output = await admission(
        { ...config, RENT_DB: connection },
        sample.path === 'generation' ? 'billing' : 'bot',
        async (ticket, track, verified) => {
          sample.observed = ticket.backend;
          const store =
            ticket.backend === 'd1'
              ? createD1Store(connection, day, verified)
              : createAirtableStore({
                  AIRTABLE_BASE_ID: stagingBase,
                  AIRTABLE_TOKEN: 'fictional',
                  PROPERTIES_TABLE_ID: tableIds.Properties,
                  RENT_CHANGES_TABLE_ID: tableIds['Rent Changes'],
                });
          return execute(sample.path, track(store));
        },
        ++index,
        undefined,
        async () => {
          switch (sample.path) {
            case 'reminder':
              return { queries: initialReads.reminder() };
            case 'tenants':
              return { queries: initialReads.tenants(day) };
            case 'charge':
              return { queries: initialReads.charge(bill) };
            case 'portfolio':
              return { queries: initialReads.portfolio() };
            default:
              return { queries: [] };
          }
        },
      );
      const databaseEnd = clock();
      const reply = Response.json(output);
      const body = await reply.json();
      const end = clock();
      check(isD1 ? requests() === 0 : requests() > 0, 'unexpected provider');
      const selectorMs = elapsed(spans);
      const actual = await effects(rows, isD1 ? db : undefined);
      Object.assign(sample, {
        status: reply.status,
        success: true,
        selectorMs,
        storeMs: databaseEnd - start - selectorMs,
        deliveryMs: end - databaseEnd,
        totalMs: end - start,
        response: digest(body),
        records: digest(actual),
        ...stats(),
      });
      const size = (await db.prepare('SELECT 1').all()).meta.size_after;
      evidence.databaseBytes = Math.max(evidence.databaseBytes ?? 0, size);
    }
    return evidence;
  } finally {
    vi.unstubAllGlobals();
    await runtime.dispose();
  }
}
